# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Workspace Context

This repo is part of the `FLUX-STACK/` workspace. The parent `../CLAUDE.md` imposes a mandatory `.ai-notes/` shared knowledge base — consult it before starting work and record findings/decisions/bugs there. Additional context files at the repo root: `llms.txt`, `llms-full.txt`, `PERFORMANCE-ISSUES.md`, `CHANGELOG.md`.

## Build Rules

After modifying source code in any package under `packages/`, you MUST rebuild before testing with the FluxStack main application.

The FluxStack app (`../FluxStack`) resolves `@fluxstack/live-*` packages via `node_modules` which points to `dist/` (compiled output), NOT the TypeScript source. Only the Vite frontend uses source aliases for `core`, `client`, and `react` — the backend (Bun) always uses `dist/`.

### Build Commands

```bash
# Rebuild a single package
bun run build:live       # @fluxstack/live, com todas as partes (packages/core/tsup.config.ts)
bun run build:old-names  # os nomes de antes da 0.15, que só repetem o @fluxstack/live
bun run check:package    # empacota, instala num projeto limpo e confere (depois do build)

# Rebuild everything
bun run build            # everything
```

`bun run build` covers everything: plugin-kit, `@fluxstack/live` and the old names.

### One package (since 0.15)

Each part keeps its folder (`packages/react`, `packages/express`...), and `packages/core/tsup.config.ts` turns each one into an entry of `@fluxstack/live`. Between them, the parts import each other by the published name (`@fluxstack/live/client`), never by path: a path would put a second copy of the class in the bundle, and `instanceof` would fail.

The `package.json` of those folders is the old name (`@fluxstack/live-react`), which only repeats the new entry (`scripts/build-old-names.ts`). A new dependency of a part goes in `packages/core/package.json`, as an optional peer.

### When to Rebuild

After any change in `src/` that another part or a test of the built package uses: `bun run build:live`.

### Package Resolution in FluxStack

| Package | Backend (Bun) | Frontend (Vite) |
|---|---|---|
| `@fluxstack/live` | `dist/` via node_modules | Source `.ts` via alias |
| `@fluxstack/live/elysia` | `dist/` via node_modules | N/A (backend only) |
| `@fluxstack/live/react` | N/A (frontend only) | Source `.ts` via alias |
| `@fluxstack/live/client` | N/A (frontend only) | Source `.ts` via alias |

## Architecture

Monorepo workspaces: `packages/*` and `examples/*`.

- `packages/core` — Framework-agnostic core (LiveServer, ComponentRegistry, StateSignature, rooms, auth, cluster)
- `packages/elysia` — Elysia.js transport adapter (thin wrapper, no security logic)
- `packages/express` — Express transport adapter
- `packages/fastify` — Fastify transport adapter
- `packages/client` — Browser client (pluggable transports: WebSocket, SSE, custom — see `specs/07-transports.md`)
- `packages/react` — React hooks and providers (LiveComponentsProvider, Live.use())
- `packages/vue` — Vue 3 composables (provideLiveConnection, useLive)
- `packages/redis` — Redis adapters (RedisRoomAdapter for room pub/sub, RedisClusterAdapter for singleton coordination)

### Core Concepts

- **LiveComponent** — Server class with reactive state synced to clients. Three levels of state:
  - `this.state` — client reads AND writes (bidirectional via actions)
  - `this.$private` — server-only, never sent to client
  - `this.$auth` — set by framework, read-only, frozen
- **LiveRoom** — Typed room (`LiveRoom<TState, TEvents, TMeta>`) with shared state and events; binary msgpack codec by default.
- **Singletons** — `static singleton = true` — one instance shared by all clients. Cluster adapter coordinates singletons across server instances.
- **Auto-discovery** — `componentsPath` option on `LiveServer` scans a directory via dynamic `import()` and generates `auto-generated-components.ts`. On first run, start the server without the import; then add `import { liveComponentClasses } from './components/auto-generated-components'` and pass `components: liveComponentClasses` alongside `componentsPath`. Reason: dev uses dynamic discovery; prod bundlers (e.g. `bun build`) need a static import chain or components end up stripped.
- **Binary frame types** (wire protocol, useful for debugging):
  - `0x02` — Room event broadcast
  - `0x03` — Room state delta (deep diff, msgpack encoded)

### Security Architecture

All security logic lives in `packages/core`. Transport adapters (elysia, express, fastify) are pure pass-through wrappers — they delegate everything to core.

Security features in core:
- HMAC-SHA256 state signing (`StateSignature.ts`)
- Hybrid nonce system: stateless HMAC validation + Map-based replay detection
- Payload sanitization against prototype pollution (`sanitize.ts`)
- Rate limiting (token bucket)
- Authentication (LiveAuthManager)
- Message size limits, room limits

### Cluster Architecture

For horizontal scaling, the cluster adapter (`IClusterAdapter`) coordinates singleton components across server instances.

Key files:
- `packages/core/src/cluster/types.ts` — `IClusterAdapter` interface and all cluster types
- `packages/core/src/cluster/index.ts` — Re-exports
- `packages/redis/src/RedisClusterAdapter.ts` — Redis implementation
- `packages/core/src/component/ComponentRegistry.ts` — Cluster integration (remote singletons, action forwarding, delta handlers)
- `packages/core/src/server/LiveServer.ts` — Accepts `cluster` option, manages lifecycle

Flow:
1. Singleton ownership via atomic Redis `SET NX EX` with pre-generated componentId (no race window)
2. Non-owner servers create `RemoteSingletonEntry` proxies
3. Actions on proxies forwarded via Redis pub/sub → owner executes → result returned
4. State deltas published by owner → proxies relay to local WebSocket clients
5. Heartbeat renews claims every 10s; verifies ownership before renewing (split-brain protection)
6. On crash: claim TTL expires, new owner recovers state from `singleton-state:{name}` key

## Testing

```bash
# Run all tests (uses vitest.workspace.ts: every package + __tests__)
bun run test:run         # one-shot
bun run test             # watch mode
bunx vitest run          # equivalent to test:run

# Run a single test file
bunx vitest run packages/core/src/__tests__/StateSignature.test.ts

# Run tests by name pattern
bunx vitest run -t "deepDiff removes keys"

# Run only one workspace project
bunx vitest run --project core
bunx vitest run --project integration

# Type check (root script = tsc --noEmit across the repo)
bun run lint
# Or per-package
bunx tsc -p packages/core/tsconfig.json --noEmit
```

The root `vitest.workspace.ts` aggregates: `plugin-kit`, `core`, `redis`, `elysia`, `express`, `fastify`, `client`, `react`, `vue`, `spatial-room`, `cli`, and the top-level `__tests__/` (integration). Vue tests run without DOM (headless custom renderer, see `packages/vue/src/__tests__/harness.ts`); vue/cli tests include integration against a real `LiveServer` in memory. The Elysia adapter also has Bun-runtime tests: `cd packages/elysia && bun test`.

Type-safety ratchet: `bun run check:any` fails if any package gains explicit `any` over `scripts/any-baseline.json`. After reducing, run `bun scripts/check-any.ts --update`.

### Cluster Integration Tests

Cluster tests require a running Redis instance. Start one via Docker:

```bash
docker run -d --name fluxstack-test-redis -p 16379:6379 redis:7-alpine
```

Tests are in `__tests__/integration/cluster-sync.test.ts` (monorepo root) and run automatically with the rest of the suite (they skip gracefully if Redis is unavailable).

## Other Scripts

```bash
bun run load-test        # node scripts/load-test.mjs
bun run publish:dry      # bash scripts/publish.sh
bun run publish:npm      # bash scripts/publish.sh --publish
bun run clean            # rm -rf packages/*/dist node_modules
```

## Conventions

- All packages use `tsup` for building (ESM output, ES2022 target)
- Unit tests use `vitest` and live in each package's `src/__tests__/`
- Cross-package integration tests live in `__tests__/` at the monorepo root
- TypeScript strict mode enabled
