# @fluxstack/live-redis

**Several [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) servers, one singleton.**

One server owns the instance. The others forward actions to it through Redis and pass the state changes on to their own clients.

> **Experimental.** Known limits in 0.11:
>
> - **Rooms do not cross instances.** Events and state are published to Redis, but no instance subscribes to them yet. Route all members of a room to the same server.
> - When the last local client of the owner leaves, the singleton is destroyed and clients on the other servers lose it.
> - Two simultaneous first mounts of a singleton on the same server can leave the second client without a working instance.
>
> A single server is not affected by any of this.

## Install

```bash
bun add @fluxstack/live @fluxstack/live-redis ioredis
```

## Start

```ts
import { Elysia } from 'elysia'
import Redis from 'ioredis'
import { LiveComponent, LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live-elysia'
import { RedisClusterAdapter } from '@fluxstack/live-redis'

class Counter extends LiveComponent<typeof Counter.defaultState> {
  static componentName = 'Counter'
  static singleton = true // only singletons are shared between servers
  static defaultState = { count: 0 }
  static updatableFields = [] as const
  static publicActions = ['increment'] as const

  increment() {
    this.state.count++
  }
}

const app = new Elysia()
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379')

const live = new LiveServer({
  transport: new ElysiaTransport(app),
  components: [Counter],
  cluster: new RedisClusterAdapter({ redis }),
})

await live.start()
app.listen(3000)
```

Run it on two servers with the same Redis. Any adapter works, not just Elysia.

## The two adapters

| Adapter               | `LiveServer` option | Purpose                                                    |
| --------------------- | ------------------- | ---------------------------------------------------------- |
| `RedisClusterAdapter` | `cluster`           | Singleton coordination, state mirroring, action forwarding |
| `RedisRoomAdapter`    | `roomPubSub`        | Publishes room events, membership and state to Redis       |

`RedisRoomAdapter` only publishes: members on other instances are not notified. If another process needs the events, call `adapter.subscribe()` there yourself. The two adapters can be used together, each created with `{ redis }`.

## How a singleton is shared

1. **A client mounts it on server A.** A claims ownership with `SET NX EX`: atomic, with an expiry.
2. **Another client mounts it on server B.** B sees the claim and creates a remote proxy instead of a second instance.
3. **That client calls an action.** B forwards it to A through pub/sub, A executes it and returns the result.
4. **The state changes on A.** The delta is published, and B sends it to its own clients.
5. **A crashes.** Its claim expires (30 s). B mounts the singleton, claims it and recovers the last state, which Redis keeps for 1 h.

### If two servers think they are the owner

- **Heartbeat.** Every 10 s the owner checks that the claim is still its own before renewing it.
- **Action guard.** Before executing a forwarded action, the owner checks again. If it lost the claim, the action is refused with `OWNERSHIP_LOST`.
- **Handover.** A server that lost ownership destroys its local instance and notifies the clients.

## Options

`RedisClusterAdapter`:

| Option              | Default                | Purpose                                                     |
| ------------------- | ---------------------- | ----------------------------------------------------------- |
| `redis`             | required               | `ioredis` client for commands                               |
| `subscriber`        | created for you        | Separate client for subscriptions                           |
| `prefix`            | `'fluxstack:cluster:'` | Prefix of the keys                                          |
| `singletonTtl`      | `30`                   | Expiry of the ownership claim, in seconds                   |
| `stateTtl`          | `3600`                 | How long the mirrored state is kept, in seconds             |
| `heartbeatInterval` | `10000`                | Interval between ownership checks, in ms                    |
| `actionTimeout`     | `5000`                 | How long to wait for a forwarded action, in ms              |

## Redis keys

| Key                                       | Expiry         | Content                                           |
| ----------------------------------------- | -------------- | ------------------------------------------------- |
| `{prefix}singleton:{componentName}`       | `singletonTtl` | Ownership claim: `instanceId:componentId`         |
| `{prefix}singleton-state:{componentName}` | `stateTtl`     | Last known state. Survives a crash of the owner   |
| `{prefix}state:{componentId}`             | `stateTtl`     | State of each component                           |
| `{prefix}delta` (pub/sub)                 |                | Channel of state changes                          |
| `{prefix}actions:{instanceId}` (pub/sub)  |                | Channel of forwarded actions, one per instance    |

## Another backend

Implement `IClusterAdapter`, exported by `@fluxstack/live`, and pass it in `cluster`.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Failover example](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/cluster-failover) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
