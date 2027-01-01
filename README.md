# FluxStack Live

**State lives on the server. Screens follow it.**

You write a class. Its state is synced to every connected browser, and its methods become functions the browser can call. Change a field on the server and the screens change, with no events to name, no payloads to version and no reducer to keep in step.

```ts
import { LiveComponent } from '@fluxstack/live'

class Counter extends LiveComponent<typeof Counter.defaultState> {
  static componentName = 'Counter'
  static updatableFields = [] as const
  static defaultState = { count: 0 }
  static publicActions = ['increment'] as const

  increment() {
    this.state.count++ // every screen using this counter updates
  }
}
```

It runs on Bun or Node.js, with Elysia, Express or Fastify, and talks to React, Vue or plain JavaScript. It is also what powers real time in [FluxStack](https://github.com/FluxStackCore/FluxStack), the full-stack framework; if you are starting a project from scratch, `bunx create-fluxstack my-app` gives you all of this already wired.

## Try it in two files

No bundler, no framework on the screen:

```bash
npm install @fluxstack/live @fluxstack/live-express @fluxstack/live-client express ws
```

```js
// server.mjs
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { LiveComponent, LiveServer } from '@fluxstack/live'
import { ExpressTransport } from '@fluxstack/live-express'

class Counter extends LiveComponent {
  static componentName = 'Counter'
  static singleton = true // one counter for everybody
  static defaultState = { count: 0 }
  static updatableFields = [] // the browser cannot write the state directly
  static publicActions = ['increment'] // it can only call this

  increment() {
    this.state.count++
  }
}

const app = express()
const httpServer = createServer(app)

const live = new LiveServer({
  transport: new ExpressTransport(app, httpServer),
  components: [Counter],
})
await live.start()

const client = fileURLToPath(import.meta.resolve('@fluxstack/live-client/browser'))
app.get('/live-client.js', (_req, res) => res.sendFile(client))
app.use(express.static('public'))
httpServer.listen(3000)
```

```html
<!-- public/index.html -->
<!doctype html>
<button id="count">0</button>
<script src="/live-client.js"></script>
<script>
  const button = document.getElementById('count')
  const counter = FluxstackLive.useLive('Counter', { count: 0 })

  counter.on((state) => (button.textContent = state.count))
  button.onclick = () => counter.call('increment')
</script>
```

Run `node server.mjs`, open <http://localhost:3000> in two windows and click.

## The same counter in React

```tsx
import { LiveComponentsProvider, useLiveComponent } from '@fluxstack/live-react'

function Counter() {
  const counter = useLiveComponent('Counter', { count: 0 })

  return (
    <button disabled={!counter.$ready} onClick={() => counter.$call('increment')}>
      {counter.$state.count}
    </button>
  )
}

export function App() {
  return (
    <LiveComponentsProvider>
      <Counter />
    </LiveComponentsProvider>
  )
}
```

Pass the class instead of the name, `Live.use(Counter)`, and the actions, payloads and return values are typed from the server code. That takes one Vite plugin to keep the class out of the browser: see [live-react](./packages/react/README.md#typed-from-the-server-class).

## Packages

Pick the core, one server adapter and one client.

|                      | Package                                                    | What it is                                                                  |
| -------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| **Core**             | [`@fluxstack/live`](./packages/core)                       | `LiveComponent`, `LiveRoom`, `LiveServer`, auth, security                    |
| **Server**           | [`@fluxstack/live-elysia`](./packages/elysia)              | Elysia (Bun)                                                                |
|                      | [`@fluxstack/live-express`](./packages/express)            | Express                                                                     |
|                      | [`@fluxstack/live-fastify`](./packages/fastify)            | Fastify                                                                     |
| **Client**           | [`@fluxstack/live-react`](./packages/react)                | React: `Live.use()`                                                         |
|                      | [`@fluxstack/live-vue`](./packages/vue)                    | Vue 3: `useLive()`                                                          |
|                      | [`@fluxstack/live-client`](./packages/client)              | Any other screen, or none                                                   |
| **When you need it** | [`@fluxstack/spatial-room`](./packages/spatial-room)       | Rooms for games: events reach only who is near                              |
|                      | [`@fluxstack/live-cli`](./packages/cli)                    | Watch the traffic and call actions from the terminal                        |
|                      | [`@fluxstack/live-redis`](./packages/redis)                | Several servers (experimental)                                              |
|                      | [`@fluxstack/plugin-kit`](./packages/plugin-kit)           | The plugin system of FluxStack, usable on its own                           |

## What a component can be

- **Private to each visitor**, by default: every mount creates its own instance.
- **Shared by everyone**, with `static singleton = true`.
- **Shared by a group**, through a room: a chat, a match, a document.

A typed room keeps state and events for its members, and secrets for itself:

```ts
// live/rooms/ChatRoom.ts
import { LiveRoom, type RoomJoinContext } from '@fluxstack/live'

export interface Message {
  from: string
  text: string
}

export class ChatRoom extends LiveRoom<{ online: number }, { banned: string[] }, { message: Message }> {
  static roomName = 'chat' // ids look like "chat:lobby"
  static defaultState = { online: 0 } // synced to the members
  static defaultMeta = { banned: [] as string[] } // never leaves the server
  static $options = { maxMembers: 100, clientEvents: [] } // browsers cannot emit events themselves

  onJoin(ctx: RoomJoinContext) {
    if (ctx.session && this.meta.banned.includes(ctx.session.id)) return false // refused
    this.setState({ online: this.state.online + 1 })
  }

  onLeave() {
    this.setState({ online: this.state.online - 1 })
  }

  say(message: Message) {
    this.emit('message', message)
  }
}
```

```ts
// live/LiveChat.ts
import { LiveComponent } from '@fluxstack/live'
import { ChatRoom, type Message } from './rooms/ChatRoom'

export class LiveChat extends LiveComponent<typeof LiveChat.defaultState> {
  static componentName = 'LiveChat'
  static defaultState = { messages: [] as Message[] }
  static updatableFields = [] as const
  static publicActions = ['send'] as const

  protected async onMount() {
    const room = this.$room(ChatRoom, 'lobby')
    room.on('message', (message) => {
      this.state.messages = [...this.state.messages.slice(-99), message]
    })
    await room.join()
  }

  send(payload: { text: string }) {
    const from = this.$auth.session?.id ?? 'guest'
    this.$room(ChatRoom, 'lobby').say({ from, text: String(payload.text).slice(0, 500) })
  }
}
```

Register both: `new LiveServer({ transport, components: [LiveChat], rooms: [ChatRoom] })`. A room class left out of `rooms` is registered when a component first uses it, and until then any browser can enter an open room with its id.

## On the wire

- **Transports.** WebSocket is always on. `sse: true` adds Server-Sent Events with POST, and `http: true` adds long-polling. The client takes one of them, a list in order of preference, or `'auto'` (WebSocket, then SSE, then HTTP). Auth, rooms and limits work the same on all three. Details in [transports](./specs/07-transports.md).
- **Small messages.** State changes are sent as a diff. Room messages are encoded in msgpack once and delivered to every member.
- **Reconnection.** The client keeps trying, and restores the component from a copy of its state signed by the server. A tampered copy is refused. For large states that change often, [`renewAsPatch`](./packages/core/README.md#large-states-that-change-often) sends only what changed in that copy.

## Security

- A browser can call only the methods in `publicActions`.
- It can write only the fields in `updatableFields`; without the list, none. `static mountFields` adds fields it can set only when mounting.
- Login, roles, permissions and custom checks go in `static auth` and `static actionAuth`.
- `static actionSchemas` validates payloads, `static actionRateLimit` limits calls, and `allowedOrigins` restricts who connects.
- Uploads are refused until a component declares `static upload`.
- The routes that list components and publish into rooms answer 403 until you pass `authorizeHttp`.

TypeScript types do not exist at run time: check payloads inside the action, or with a schema.

## Several servers (experimental)

`@fluxstack/live-redis` coordinates singletons between servers: one server owns the instance, and the others forward actions to it.

```ts
import { Elysia } from 'elysia'
import Redis from 'ioredis'
import { LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live-elysia'
import { RedisClusterAdapter } from '@fluxstack/live-redis'
import { Counter } from './live/Counter'

const app = new Elysia()
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379')

const server = new LiveServer({
  transport: new ElysiaTransport(app),
  components: [Counter],
  cluster: new RedisClusterAdapter({ redis }),
})
```

> **Rooms:** by default each server has its own events, state and member count for a room. With `roomPubSub: new RedisRoomAdapter({ redis })` they share the list of who is in it; add `relayRoomEvents: true` for the events and `shareRoomState: true` for the state, `meta`, `memberCount` and `maxMembers`. Read [what happens when two servers write at the same time](./packages/redis/README.md#room-state-between-servers) first. A single server is not affected by this.

How ownership, failover and the Redis keys work, and every option, is in [live-redis](./packages/redis/README.md). For another backend, implement `IClusterAdapter`.

## Working on this repository

```bash
bun install
bun run build                                          # every package
bun run build:core                                     # just one: build:client, build:react, build:adapters...
bunx vitest run                                        # tests
bunx tsc -p packages/core/tsconfig.json --noEmit       # types
bun run lint
```

The tests of `live-redis` need a Redis on port 16379: `docker run -d -p 16379:6379 redis:7-alpine`. The packages use each other through `dist/`, so rebuild one before testing another that depends on it.

What changed: [CHANGELOG.md](./CHANGELOG.md). How each part works inside, in Portuguese: [specs](./specs/README.md).

## License

[MIT](./LICENSE)
