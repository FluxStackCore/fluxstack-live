# @fluxstack/live/fastify

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/live-fastify`, only repeats `@fluxstack/live/fastify` and gets no more versions.

**Real-time components on your [Fastify](https://fastify.dev) server.**

The adapter that connects [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) to Fastify, on Node.js or Bun, through `@fastify/websocket`.

## Install

```bash
npm install @fluxstack/live fastify @fastify/websocket
```

Fastify 4.16 or newer, `@fastify/websocket` 10 or newer.

## Start

```ts
import websocket from '@fastify/websocket'
import Fastify from 'fastify'
import { LiveComponent, LiveServer } from '@fluxstack/live'
import { FastifyTransport } from '@fluxstack/live/fastify'

class Counter extends LiveComponent<typeof Counter.defaultState> {
  static componentName = 'Counter'
  static singleton = true // one counter for everybody
  static defaultState = { count: 0 }
  static updatableFields = [] as const // the browser cannot write the state directly
  static publicActions = ['increment'] as const // it can only call this

  increment() {
    this.state.count++
  }
}

const app = Fastify()
await app.register(websocket, { options: { maxPayload: 1024 * 1024 } }) // message limit: 1 MB

const live = new LiveServer({
  transport: new FastifyTransport(app),
  components: [Counter],
  sse: true, // optional, next to WebSocket
  http: true, // optional
})

await live.start()

// so that app.close() ends the SSE and long-polling clients; the shortcuts below already do this
app.addHook('preClose', async () => live.closeHttpSessions())
app.addHook('onClose', () => live.shutdown())

await app.listen({ port: 3000 })
```

Size limit and compression belong to `@fastify/websocket`, so they go in its `options`.

Now use `Counter` from [React](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/react#readme), [Vue](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/vue#readme) or [plain JavaScript](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/client#readme). All the options are in [`LiveServer`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/core#liveserver-options).

## Shortcuts

As a Fastify plugin, which loads the components from a folder and serves the browser client at `/live-client.js`:

```ts
import { join } from 'node:path'
import Fastify from 'fastify'
import { live } from '@fluxstack/live/fastify'

const app = Fastify()
await app.register(live, { componentsPath: join(import.meta.dirname, 'components') })
await app.listen({ port: 3000 })
```

The `LiveServer` is in `app.liveServer`. If you prefer a function, `const { liveServer } = await fastifyLive(app, options)` does the same.

Both accept `componentsPath`, `wsPath`, `httpPrefix`, `authorizeHttp`, `sse`, `http`, `clientPath`, `roomPubSub`, `relayRoomEvents`, `shareRoomState`, `cluster` and `debug`. For a list of classes, wire it by hand as in the first example.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Example app](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/fastify-basic) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
