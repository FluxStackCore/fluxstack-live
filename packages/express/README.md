# @fluxstack/live/express

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/live-express`, only repeats `@fluxstack/live/express` and gets no more versions.

**Real-time components on the [Express](https://expressjs.com) app you already have.**

The adapter that connects [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) to Express, on Node.js or Bun. Your routes and middleware stay where they are.

## Install

```bash
npm install @fluxstack/live express ws
```

Express 4 or newer, `ws` 8 or newer.

## Start

```ts
import { createServer } from 'node:http'
import express from 'express'
import { LiveComponent, LiveServer } from '@fluxstack/live'
import { ExpressTransport } from '@fluxstack/live/express'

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

const app = express()
const httpServer = createServer(app)

const live = new LiveServer({
  transport: new ExpressTransport(app, httpServer),
  components: [Counter],
  sse: true, // optional, next to WebSocket
  http: true, // optional
})

await live.start()
httpServer.listen(3000) // httpServer, not app
```

Now use `Counter` from [React](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/react#readme), [Vue](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/vue#readme) or [plain JavaScript](https://github.com/FluxStackCore/fluxstack-live#try-it-in-two-files). All the options are in [`LiveServer`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/core#liveserver-options).

## Shortcuts

Two helpers do the wiring for you. They load the components from a folder, and serve the browser client at `/live-client.js`.

As a middleware:

```ts
import { join } from 'node:path'
import express from 'express'
import { live } from '@fluxstack/live/express'

const app = express()
app.use(live(app, { componentsPath: join(import.meta.dirname, 'components') }))
app.listen(3000)
```

The routes answer from where `app.use(live(...))` is. Put CORS, sessions and `express.json()` before it, and your 404 handler or SPA fallback after it: what comes after it does not run for these routes.

Or as a function that hands you the server:

```ts
import { join } from 'node:path'
import express from 'express'
import { expressLive } from '@fluxstack/live/express'

const { httpServer, liveServer } = await expressLive(express(), {
  componentsPath: join(import.meta.dirname, 'components'),
})
httpServer.listen(3000)
```

They accept `componentsPath`, `wsPath`, `httpPrefix`, `authorizeHttp`, `sse`, `http`, `clientPath`, `roomPubSub`, `relayRoomEvents`, `shareRoomState`, `cluster`, `debug` and the options below. For a list of classes, wire it by hand as in the first example.

## WebSocket options

```ts
import { createServer } from 'node:http'
import express from 'express'
import { ExpressTransport } from '@fluxstack/live/express'

const app = express()
const transport = new ExpressTransport(app, createServer(app), {
  maxPayload: 1024 * 1024, // 1 MB; the default is 10 MB
  perMessageDeflate: true, // compression; off by default
})
```

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · Examples: [basic](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/express-basic), [with login](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/express-auth) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
