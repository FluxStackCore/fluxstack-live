# @fluxstack/live

Real-time server-client state synchronization for any Node.js framework.

Live Components turn server-side classes into reactive state that syncs automatically with connected clients over WebSocket. Write your logic once on the server, and clients receive state updates in real-time.

## Packages

| Package | Description |
|---|---|
| `@fluxstack/live` | Framework-agnostic core (LiveServer, ComponentRegistry, auth, security, rooms) |
| `@fluxstack/live-elysia` | Elysia.js transport adapter |
| `@fluxstack/live-express` | Express transport adapter |
| `@fluxstack/live-fastify` | Fastify transport adapter |
| `@fluxstack/live-client` | Browser WebSocket client |
| `@fluxstack/live-react` | React hooks and providers (`Live.use()`) |
| `@fluxstack/live-vue` | Vue 3 composables (`useLive()`, `provideLiveConnection()`) |
| `@fluxstack/live-redis` | Redis adapters for horizontal scaling (experimental) |

## Quick Start

### Server (Elysia)

```typescript
import { Elysia } from 'elysia'
import { LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live-elysia'
import { join } from 'path'

// Add this import AFTER first run (start() generates this file)
import { liveComponentClasses } from './components/auto-generated-components'

const app = new Elysia()
const server = new LiveServer({
  transport: new ElysiaTransport(app),
  componentsPath: join(import.meta.dir, 'components'), // auto-discovers on start()
  components: liveComponentClasses,                     // included in production bundle
})

await server.start()
app.listen(3000)
```

> **First run:** Start the server with just `componentsPath` (without the import). `start()` generates `auto-generated-components.ts` in the components directory. Then add the import and `components: liveComponentClasses` to your code.
>
> **Why both?** In dev, `componentsPath` discovers components via dynamic `import()` from the filesystem — no setup needed. But production bundlers (like `bun build`) compile everything into one file, so dynamic filesystem imports are lost and the server would start with 0 components. The `components[]` import gives the bundler a static import chain to follow, ensuring all component classes end up in the bundle.

### Component

```typescript
import { LiveComponent } from '@fluxstack/live'

export class Counter extends LiveComponent<{ count: number }> {
  static componentName = 'Counter'
  static defaultState = { count: 0 }
  static publicActions = ['increment', 'decrement'] as const

  increment() {
    this.setState({ count: this.state.count + 1 })
  }

  decrement() {
    this.setState({ count: this.state.count - 1 })
  }
}
```

### Client (React)

```tsx
import { Live } from '@fluxstack/live-react'
import { Counter } from '@server/live/Counter'

function App() {
  const counter = Live.use(Counter)

  return (
    <div>
      <p>Count: {counter.count}</p>
      <button onClick={() => counter.increment()}>+</button>
      <button onClick={() => counter.decrement()}>-</button>
    </div>
  )
}
```

> Import the component **class** (not `import type`): `Live.use()` reads its name, initial state and actions from it. Add `liveStripPlugin()` from `@fluxstack/live/build` to your Vite config so the server code stays out of the browser bundle. It acts on `@server/live/*` imports made from files inside a `client/` folder.

## Features

- **Auto-discovery**: Point `componentsPath` to a directory — `start()` discovers components and generates `auto-generated-components.ts` automatically
- **Singletons**: `static singleton = true` — one instance shared by all clients
- **Typed Rooms**: `LiveRoom<TState, TMeta, TEvents>` with end-to-end type inference and binary msgpack codec
- **Auth**: Per-component and per-action authorization (`static auth`, `static actionAuth`)
- **State signing**: HMAC-SHA256 state signing for tamper detection + rehydration on reconnect
- **Rate limiting**: Per-action rate limits (`static actionRateLimit`)
- **Binary delta**: Deep diff + msgpack — only changed fields sent over the wire, zero npm dependencies
- **Horizontal scaling** (experimental): Cluster adapter for multi-server singleton coordination

## Typed Rooms (LiveRoom)

Define rooms as classes with typed state, events, and metadata. The binary codec (msgpack) is used automatically — no configuration needed.

### Room Definition

```typescript
import { LiveRoom, type RoomJoinContext } from '@fluxstack/live'

export interface Message { from: string; text: string; timestamp: number }

export class ChatRoom extends LiveRoom<
  { messages: Message[]; userCount: number },                   // TState (synced)
  { topic: string },                                            // TMeta (server-only)
  { 'message:new': Message; 'user:joined': { name: string } }   // TEvents
> {
  static roomName = 'chat'  // rooms are created as "chat:{id}"
  static defaultState = { messages: [] as Message[], userCount: 0 }
  static defaultMeta = { topic: 'general' }

  onJoin(ctx: RoomJoinContext) {
    this.setState({ userCount: this.state.userCount + 1 })
    this.emit('user:joined', { name: ctx.userId ?? 'Anonymous' })
  }

  onLeave() {
    this.setState({ userCount: this.state.userCount - 1 })
  }

  sendMessage(from: string, text: string) {
    const msg = { from, text, timestamp: Date.now() }
    this.emit('message:new', msg)  // binary msgpack broadcast to all members
    return msg
  }
}
```

### Server Component

```typescript
import { LiveComponent } from '@fluxstack/live'
import { ChatRoom, type Message } from './rooms/ChatRoom'

export class LiveChat extends LiveComponent<{ messages: Message[] }> {
  static componentName = 'LiveChat'
  static defaultState = { messages: [] as Message[] }
  static publicActions = ['send'] as const

  protected onMount() {
    const room = this.$room(ChatRoom, 'general')  // fully typed
    room.join()
    room.on('message:new', (msg) => {              // msg is typed as Message
      this.setState({ messages: [...this.state.messages, msg] })
    })
  }

  send(payload: { text: string }) {
    const room = this.$room(ChatRoom, 'general')
    room.emit('message:new', { from: 'user', text: payload.text, timestamp: Date.now() })
  }
}
```

### Client (React)

```tsx
import { Live } from '@fluxstack/live-react'
import { useEffect } from 'react'
import { LiveChat } from '@server/live/LiveChat'
import type { ChatRoom } from '@server/live/rooms/ChatRoom'

function Chat() {
  const chat = Live.use(LiveChat)
  const { $room } = chat

  // Listen to binary room events (typed!)
  useEffect(() => $room<ChatRoom>('chat:general').on('message:new', (msg) => {
    console.log(msg.from, msg.text)  // fully typed
  }), [$room])

  return (
    <div>
      {chat.messages.map(m => <p key={m.timestamp}>{m.text}</p>)}
      <button onClick={() => chat.send({ text: 'Hello!' })}>Send</button>
    </div>
  )
}
```

### Binary Protocol

Room events and state updates are automatically serialized with msgpack (zero npm dependencies). The wire format:

```
[frameType:u8][compIdLen:u8][compId:utf8][roomIdLen:u8][roomId:utf8][eventLen:u16BE][event:utf8][payload:msgpack]
```

- Frame type `0x02`: Room event broadcast
- Frame type `0x03`: Room state update (deep diff — only changed fields)

The server encodes the payload once and prepends a per-member header, so broadcast cost is O(1) encode + O(n) header prepend.

### Custom Codec

Override the default msgpack codec per room:

```typescript
export class MyRoom extends LiveRoom<...> {
  static roomName = 'my'
  static $options = { codec: 'json' as const }  // JSON over binary frames
  // or: static $options = { codec: myCustomCodec }  // { encode, decode }
}
```

### State Delta Sync

Room state updates use deep diff by default. When you call `setState({ score: 10 })`, the server:

1. Computes `computeDeepDiff(currentState, updates)` — only changed fields
2. Encodes the delta with msgpack
3. Broadcasts the binary frame to all room members
4. Client applies `deepMerge(localState, delta)` — preserves unchanged fields

## Horizontal Scaling (Cluster)

When running multiple server instances behind a load balancer, singletons need coordination — only one server should own the instance, and others must proxy to it.

> **Experimental.** Known limits in 0.11:
>
> - **Rooms do not cross instances.** Events and state are published to Redis, but no instance subscribes to them yet. Route all members of a room to the same server.
> - When the last local client of the owner leaves, the singleton is destroyed and clients on the other servers lose it.
> - Two simultaneous first mounts of a singleton on the same server can leave the second client without a working instance.
>
> A single server is not affected by any of this.

The cluster adapter coordinates this:

```typescript
import { Elysia } from 'elysia'
import Redis from 'ioredis'
import { LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live-elysia'
import { RedisClusterAdapter } from '@fluxstack/live-redis'

const app = new Elysia()
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379')

const server = new LiveServer({
  transport: new ElysiaTransport(app),
  componentsPath: './src/components',
  cluster: new RedisClusterAdapter({ redis }),
})
```

No changes to components or client code. The cluster adapter manages:

- **Singleton ownership**: Atomic claim via Redis `SET NX EX`. First server wins, others create transparent proxies.
- **Action forwarding**: Actions on proxy servers are forwarded to the owner via Redis pub/sub.
- **State delta broadcasting**: Owner publishes state changes; proxy servers relay to their local clients.
- **Failover recovery**: If the owner crashes, its claim expires (TTL). The next server claims ownership and recovers state from Redis.
- **Split-brain protection**: Heartbeat verifies ownership before renewing. If another server took over, the old owner is notified and stops serving.

### Architecture

```
                    Load Balancer
                   /             \
            Server A              Server B
            (owner)               (proxy)
               |                     |
         [CounterSingleton]    [RemoteProxy]
          state: {count: 5}     lastState: {count: 5}
               |                     |
            clients               clients
            ws1, ws2              ws3, ws4
               \                   /
                \                 /
              Redis (pub/sub + state mirror)
              - singleton:Counter → "instA:live-xxx"
              - singleton-state:Counter → {count: 5}
```

### Redis Keys

| Key Pattern | TTL | Purpose |
|---|---|---|
| `fluxstack:cluster:singleton:{name}` | 30s (heartbeat) | Ownership claim (atomic SET NX) |
| `fluxstack:cluster:singleton-state:{name}` | 1h | State mirror (survives crash) |
| `fluxstack:cluster:state:{componentId}` | 1h | Per-component state snapshot |
| `fluxstack:cluster:delta` (channel) | - | State delta pub/sub (global) |
| `fluxstack:cluster:actions:{instanceId}` (channel) | - | Action forwarding (per-instance) |

### Configuration

```typescript
new RedisClusterAdapter({
  redis,                          // ioredis client (required)
  subscriber: subscriberRedis,    // separate client for subscriptions (optional, auto-created)
  prefix: 'fluxstack:cluster:',   // key prefix (default)
  stateTtl: 3600,                 // state mirror TTL in seconds (default: 1h)
  singletonTtl: 30,               // singleton claim TTL in seconds (default: 30s)
  heartbeatInterval: 10_000,      // heartbeat interval in ms (default: 10s)
  actionTimeout: 5_000,           // action forwarding timeout in ms (default: 5s)
})
```

### Custom Adapter

Implement `IClusterAdapter` to use a different backend (e.g., NATS, Kafka, etcd):

```typescript
import type { IClusterAdapter } from '@fluxstack/live'

class MyClusterAdapter implements IClusterAdapter {
  readonly instanceId: string
  // ... implement all methods
}
```

## Room Scaling

For cross-instance room events (separate from singleton coordination):

```typescript
import { RedisRoomAdapter } from '@fluxstack/live-redis'

const server = new LiveServer({
  transport: new ElysiaTransport(app),
  roomPubSub: new RedisRoomAdapter({ redis }),   // room events across instances
  cluster: new RedisClusterAdapter({ redis }),    // singleton coordination
})
```

## Development

```bash
# Install
bun install

# Build all packages
bun run build

# Build specific package
bun run build:core
bun run build:client
bun run build:react

# Run tests
bunx vitest run

# Type check
bunx tsc -p packages/core/tsconfig.json --noEmit
```

## License

MIT
