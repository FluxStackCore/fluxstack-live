# @fluxstack/live-redis

**Several [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) servers, one singleton.**

One server owns the instance. The others forward actions to it through Redis and pass the state changes on to their own clients.

> **Experimental.** Known limit: **room state does not cross instances**, each server has its own. If a room uses its state, route all its members to the same server. Presence (`static presence` on a room) does cross, and events do [if you ask for it](#room-events-between-servers). A single server is not affected by this.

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

| Adapter               | `LiveServer` option | Purpose                                                     |
| --------------------- | ------------------- | ----------------------------------------------------------- |
| `RedisClusterAdapter` | `cluster`           | Singleton coordination, state mirroring, action forwarding  |
| `RedisRoomAdapter`    | `roomPubSub`        | Shares room presence and, if asked, events; keeps the state |

`RedisRoomAdapter` shares who is in each room between servers. Events, membership and state are published, but by themselves do not reach the members on other instances. If another process needs them, call `adapter.subscribe()` there yourself. The two adapters can be used together, each created with `{ redis }`.

## Room events between servers

Off by default. Turn it on in every server:

```ts
const live = new LiveServer({
  transport: new ElysiaTransport(app),
  rooms: [ChatRoom],
  roomPubSub: new RedisRoomAdapter({ redis }),
  relayRoomEvents: true,
})
```

`emit()` in a room then reaches the browsers and the `.on()` handlers of its members on the other servers, once each, in the order of the server that sent it, from the moment `join()` finishes.

- **`onEvent` runs only on the server that emitted**, so what it saves is saved once. `.on()` handlers belong to a component and run on every server: one that writes to a database writes once per component.
- **The room must be open on the server that emits**, as before: `emit()` in a room with no members there goes nowhere.
- **Events travel as JSON**: a `Date` arrives as text, and a `Uint8Array` does not arrive as one.
- Names that start with `$` belong to the framework and do not cross. Neither does `emitNearby()` of spatial rooms, except for a member without a position, whose event goes to everyone.
- A room with a `LiveRoom` class on one server and without it on another, with the same id, do not hear each other. Register the same classes everywhere.

What it does **not** do:

- **State.** `setState()` stays on its server, also in `emitWithState()`: put in the event what the others need, instead of pointing to `room.state`.
- **Counting.** `memberCount`, `maxMembers` and the join and leave notices are of one server. For who is in the room, use `static presence`.
- **One order for everybody.** Two servers that emit at the same time may be seen in a different order by each member.
- **Delivery while Redis reconnects.** What is sent in the meantime is lost or arrives late, and is not sent again. If Redis does not answer, joining a room waits up to 2 seconds and goes on without the events of the other servers, which start to arrive when Redis is back.

## Room state kept in Redis

`RedisRoomAdapter` keeps the state of each room for 24 h after its last change. The server does not read it by itself: to continue from there when a room opens, load it in `onCreate`.

```ts
class GameRoom extends LiveRoom<{ players: Record<string, { x: number }>; log: string[] }> {
  static roomName = 'game'
  static defaultState = { players: {}, log: [] }

  async onCreate() {
    const saved = await roomAdapter.getPersistedState<typeof this.state>(this.id)
    if (saved) this.setState(saved)
  }
}
```

- **Each field of the state is saved whole**, as JSON: what JSON cannot hold, like a `Date` or a `Uint8Array`, does not come back the same.
- **Two servers with the same room open** do not erase each other when they change different fields. In the same field the last one wins, for the whole field: if both add a person to `players`, one of the two is lost. What is saved is then a combination of the two, because each server has a state of its own.
- **A room that closed and opens again** without loading what was saved replaces it, whole, on its first change. Until then `getPersistedState()` returns the previous one. A server that crashed does not count as having the room open, as soon as Redis notices that its connection is gone.
- **What 0.13.0 and earlier saved is not read**: it could have parts missing. Those keys (`{prefix}state:{roomId}`) expire by themselves, unless you use `stateTtl: 0`.

`deletePersistedState(roomId)` deletes it.

## How a singleton is shared

1. **A client mounts it on server A.** A claims ownership with `SET NX EX`: atomic, with an expiry.
2. **Another client mounts it on server B.** B sees the claim and creates a remote proxy instead of a second instance.
3. **That client calls an action.** B forwards it to A through pub/sub, A executes it and returns the result.
4. **The state changes on A.** The delta is published, and B sends it to its own clients.
5. **A stops, or its last client leaves.** B claims the singleton and recovers the last state, which Redis keeps for 1 h. Its clients notice nothing: the component id stays the same.

B checks who the owner is before forwarding an action, when a client mounts, and every 5 s for screens that only watch. After an orderly stop the next action already runs on B. After a crash, B waits for the claim of A to expire (30 s): until then actions end in a timeout. They are not repeated, because A may have run them.

The new owner is a new instance with the saved state: `onMount()` runs again, and what was only in `$private` is gone.

### If two servers think they are the owner

- **Heartbeat.** Every 10 s the owner checks that the claim is still its own before renewing it, together with the saved state.
- **Action guard.** Before executing a forwarded action, the owner checks again. If it lost the claim it does not run it, and the server that forwarded it looks for the new owner and tries again.
- **Handover.** A server that lost ownership destroys its local instance, and its clients go on with the one of the new owner.

## Options

`RedisClusterAdapter`:

| Option              | Default                | Purpose                                                                 |
| ------------------- | ---------------------- | ----------------------------------------------------------------------- |
| `redis`             | required               | `ioredis` client for commands                                           |
| `subscriber`        | created for you        | Separate client for subscriptions                                       |
| `prefix`            | `'fluxstack:cluster:'` | Prefix of the keys                                                      |
| `singletonTtl`      | `30`                   | Expiry of the ownership claim, in seconds                               |
| `stateTtl`          | `3600`                 | How long the saved state outlives its owner, in seconds                 |
| `heartbeatInterval` | `10000`                | Interval between ownership checks, in ms. At most a third of `stateTtl` |
| `actionTimeout`     | `5000`                 | How long to wait for a forwarded action, in ms                          |

`RedisRoomAdapter`:

| Option       | Default             | Purpose                                                                    |
| ------------ | ------------------- | -------------------------------------------------------------------------- |
| `redis`      | required            | `ioredis` client for commands                                              |
| `subscriber` | created for you     | Separate client for subscriptions                                          |
| `prefix`     | `'fluxstack:room:'` | Prefix of the keys                                                         |
| `stateTtl`   | `86400`             | How long the state is kept after the last change, in seconds. `0`: forever |

## Redis keys

`RedisClusterAdapter`:

| Key                                       | Expiry         | Content                                         |
| ----------------------------------------- | -------------- | ----------------------------------------------- |
| `{prefix}singleton:{componentName}`       | `singletonTtl` | Ownership claim: `instanceId:componentId`       |
| `{prefix}singleton-state:{componentName}` | `stateTtl`     | Last known state. Survives a crash of the owner |
| `{prefix}state:{componentId}`             | `stateTtl`     | State of each component                         |
| `{prefix}delta` (pub/sub)                 |                | Channel of state changes                        |
| `{prefix}actions:{instanceId}` (pub/sub)  |                | Channel of forwarded actions, one per instance  |

`RedisRoomAdapter`:

| Key                                                    | Expiry     | Content                                                                                       |
| ------------------------------------------------------ | ---------- | --------------------------------------------------------------------------------------------- |
| `{prefix}fields:{roomId}`                              | `stateTtl` | Hash: `f:{field}` is a field of the state, as JSON; `w:{instanceId}` a server that changes it |
| `{prefix}ch:{roomId}` (pub/sub)                        |            | Channel of the events, membership and state changes of a room                                 |
| `{prefix}ch:$events:{class\|plain}:{roomId}` (pub/sub) |            | Channel of `relayRoomEvents`                                                                  |
| `{prefix}server:{instanceId}` (pub/sub)                |            | Nothing is sent: being subscribed tells the others that the server is running                 |

## Another backend

Implement `IClusterAdapter`, exported by `@fluxstack/live`, and pass it in `cluster`. What the servers rely on:

- `claimSingleton` is atomic, and `releaseSingleton` removes only the claim of the instance that calls it.
- `loadState` returns the state while the owner lives, even if it does not change for hours. A mount waits up to 5 s for it, and then fails instead of showing an empty state.
- The handler of `onDelta` receives the `instanceId` of who published.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Failover example](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/cluster-failover) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
