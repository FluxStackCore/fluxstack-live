# @fluxstack/plugin-kit

**A plugin is an object with a name and the hooks it cares about.**

The plugin system of [FluxStack](https://github.com/FluxStackCore/FluxStack): the types to write a plugin and the runtime that sets plugins up, calls them in order and shuts them down. It has no dependencies and works outside FluxStack too.

## Install

```bash
bun add @fluxstack/plugin-kit
```

## Write a plugin

```ts
import type { Plugin } from '@fluxstack/plugin-kit'

export const requestLog: Plugin = {
  name: 'request-log',
  dependencies: [], // names of plugins to set up before this one
  setup: async (ctx) => {
    ctx.logger.info('Ready')
  },
  onRequest: async (ctx) => {
    console.log(ctx.method, ctx.path)
  },
}
```

In a FluxStack app, register it in `app/server/index.ts` with `.use(requestLog)`.

Need the body of the request? Call `await ctx.readBody?.()`, or set `requestBody: true` on the plugin to receive it ready in `ctx.body`.

## Run plugins in your own app

```ts
import { type Logger, type Plugin, PluginManager } from '@fluxstack/plugin-kit'

declare const logger: Logger // yours
declare const requestLog: Plugin

const manager = new PluginManager({
  config: { appName: 'my-app' }, // reaches every plugin as ctx.config
  settings: { allowedPlugins: [] },
  logger,
  clientHooks: { register: (hook, code) => console.log(hook, code.length) }, // scripts for the browser
})

await manager.registerPlugin(requestLog)
await manager.initialize() // every setup, in dependency order
// manager.executeHook('onRequest', context) on each request
await manager.shutdown() // onServerStop, in reverse order
```

- If a plugin fails, the others go on, except those that depend on it.
- Each hook has a timeout (30 s by default) and optional retries.
- Plugins are registered by you. `initialize()` does not look for them on disk.

## npm plugins need permission

A package from npm runs with full access to your process, so it must be allowed by name in `settings.allowedPlugins`:

- `PluginManager` and `PluginRegistry` refuse a plugin named `@scope/...` or `fluxstack-plugin-*` that is not on the list.
- `PluginDiscovery` takes its own `allowedPlugins` and refuses unlisted packages without importing them.

`enforceNpmWhitelist: false` turns the check off in both.

## Coming from `@fluxstack/sdk`

This package replaces it.

## For maintainers

It has its own version and is not in `scripts/publish.sh`. From the repository root, `bun run build:plugin-kit` builds it and `bunx vitest run --project plugin-kit` tests it. Publish with `npm publish` in `packages/plugin-kit`, which builds first.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · Plugins built with it: [CSRF protection](https://github.com/FluxStackCore/csrf-protection), [crypto auth](https://github.com/FluxStackCore/crypto-auth)

MIT
