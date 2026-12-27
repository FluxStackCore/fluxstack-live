# @fluxstack/plugin-kit

Plugin system for FluxStack: the types used to write a plugin and the runtime that loads and runs
it. Used by the FluxStack app and by external plugin packages. No runtime dependencies.

## Writing a plugin

```ts
import type { Plugin } from '@fluxstack/plugin-kit'

export const myPlugin: Plugin = {
  name: 'my-plugin',
  dependencies: ['database'], // set up first, stopped last
  setup: async (ctx) => {
    ctx.logger.info('Plugin ready')
  },
  onRequest: async (ctx) => {
    // ctx.path, ctx.method, ctx.headers, await ctx.readBody?.()
  },
}
```

In a FluxStack app, register it with `framework.use(myPlugin)`.

## Running plugins

```ts
import { PluginManager } from '@fluxstack/plugin-kit'

const manager = new PluginManager({ config, settings: { allowedPlugins: [] }, logger, clientHooks })
await manager.registerPlugin(myPlugin)
await manager.initialize() // runs every setup, in dependency order
await manager.executeHook('onRequest', requestContext)
await manager.shutdown() // onServerStop, in reverse order
```

- One plugin failing does not stop the others, except those that depend on it: they are not set up.
- Each hook has a timeout (30 s by default) and optional retries.
- `initialize()` does not read the file system. Plugins are registered explicitly.

## npm plugins and the whitelist

A package installed from npm runs with full access to the process, so it must be listed by name:

- `PluginRegistry` / `PluginManager`: `settings.allowedPlugins`. Plugins named `@scope/...` or
  `fluxstack-plugin-*` are refused at registration when they are not listed.
- `PluginDiscovery`: the `allowedPlugins` option. Unlisted packages in `node_modules` are refused
  without being imported.

`enforceNpmWhitelist: false` turns this off in both.

## Relationship to `@fluxstack/sdk`

`@fluxstack/sdk@1.0.0` is the predecessor of this package. Use plugin-kit instead.

## Building

```bash
bun run build:plugin-kit                    # from the monorepo root → dist/ (ESM, CJS and types)
bunx vitest run --project plugin-kit        # tests, also from the root
cd packages/plugin-kit && bun run typecheck
```

This package has its own version and is not in `scripts/publish.sh`. Publish it with
`cd packages/plugin-kit && npm publish`, which builds first.
