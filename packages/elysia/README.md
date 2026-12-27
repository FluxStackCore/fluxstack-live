# @fluxstack/live-elysia

**Real-time components on your [Elysia](https://elysiajs.com) server.**

The adapter that connects [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) to Elysia, using Bun's native WebSocket. It adds a route; the rest of your app stays as it is.

## Install

```bash
bun add @fluxstack/live @fluxstack/live-elysia elysia
```

It needs Bun and Elysia 1 or newer.

## Start

```ts
import { Elysia } from 'elysia'
import { LiveComponent, LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live-elysia'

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

const app = new Elysia()

const live = new LiveServer({
  transport: new ElysiaTransport(app),
  components: [Counter],
  sse: true, // optional, next to WebSocket
  http: true, // optional
})

await live.start()
app.listen(3000)
```

Now use `Counter` from [React](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/react#readme), [Vue](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/vue#readme) or [plain JavaScript](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/client#readme).

## What it adds to the app

| Address                             | When                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| `/api/live/ws`                      | Always. Change it with `wsPath`                                                   |
| `/api/live/sse/*`, `/api/live/http/*` | With `sse: true` and `http: true`                                               |
| `/api/live/stats` and others        | Monitoring. They answer 403 until you pass `authorizeHttp`                        |

All the options are in [`LiveServer`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/core#liveserver-options). Authentication, limits and state signing happen in the core, so they are the same in every adapter.

## Message size

```ts
import { Elysia } from 'elysia'
import { ElysiaTransport } from '@fluxstack/live-elysia'

const app = new Elysia()
const transport = new ElysiaTransport(app, { maxPayloadLength: 1024 * 1024 }) // 1 MB; the default is 4 MB
```

Bun has a single limit per server, so it also applies to your other `.ws()` routes.

## A page without a bundler

Install `@fluxstack/live-client` and serve its browser file:

```ts
import { Elysia } from 'elysia'

const bundle = Bun.resolveSync('@fluxstack/live-client/browser', import.meta.dir)
const app = new Elysia().get('/live-client.js', () => Bun.file(bundle))
```

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Example app](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/elysia-basic) · [FluxStack, the full-stack framework on Elysia](https://github.com/FluxStackCore/FluxStack)

MIT
