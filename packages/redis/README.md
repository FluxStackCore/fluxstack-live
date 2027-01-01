# @fluxstack/live/redis

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/live-redis`, only repeats `@fluxstack/live/redis` and gets no more versions.

**Several [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) servers, one singleton.**

One server owns the instance. The others forward actions to it through Redis and pass the state changes on to their own clients.

> **Experimental.** Rooms cross servers only if you ask: their [events](#room-events-between-servers) and their [state](#room-state-between-servers) are two options, off by default. Presence (`static presence` on a room) always crosses. Known limit: **a singleton that joins a room** passes what the room sends only to the people on the server that owns the singleton.

## Install

```bash
bun add @fluxstack/live ioredis
```

## Start

```ts
import { Elysia } from 'elysia'
import Redis from 'ioredis'
import { LiveComponent, LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live/elysia'
import { RedisClusterAdapter } from '@fluxstack/live/redis'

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
| `RedisRoomAdapter`    | `roomPubSub`        | Shares room presence and, if asked, events and state        |

`RedisRoomAdapter` shares who is in each room between servers. Events, membership and state are published, but by themselves do not reach the members on other instances. Ask for it with `relayRoomEvents` and `shareRoomState`, below. If a process that is not a `LiveServer` needs them, call `adapter.subscribe()` there yourself. The two adapters can be used together, each created with `{ redis }`.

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

- **State and counting.** That is `shareRoomState`, below. Without it, `setState()`, `memberCount`, `maxMembers` and the join and leave notices are of one server: put in the event what the others need, instead of pointing to `room.state`.
- **Access rules that change while the room is open.** Each server checks `onJoin` against its own `state` and `meta`. A password or a ban set on one server is not known by the others, and who enters there still receives the events of this one. If who may enter depends on them, turn on `shareRoomState` too.
- **One order for everybody.** Two servers that emit at the same time may be seen in a different order by each member.
- **Delivery while Redis reconnects.** What is sent in the meantime is lost or arrives late, and is not sent again. If Redis does not answer, joining a room waits up to 2 seconds and goes on without the events of the other servers, which start to arrive when Redis is back.

## Room state between servers

Off by default. Turn it on in every server:

```ts
const live = new LiveServer({
  transport: new ElysiaTransport(app),
  rooms: [ChatRoom],
  roomPubSub: new RedisRoomAdapter({ redis }),
  shareRoomState: true,
  relayRoomEvents: true, // events are another option: most apps want both
})
```

A room is then the same on all of them: its `state`, its `meta`, `memberCount`, `maxMembers`, and the `$sub:join` and `$sub:leave` notices. `setState()` is still synchronous, and room classes stay as they are.

No server owns a room. Redis keeps an ordered log of its changes, and each server shows that log with its own changes that are not there yet on top. All of them, their browsers and Redis end with the same state. When a server stops, nothing has to be handed over.

### Two servers that write at the same time

What travels is what the write did, and not the whole state:

| Write                                                     | Result                                                                        |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Different fields, also inside objects, like `players.ana` | Both stay                                                                     |
| Items added to a list, `[...messages, message]`           | Both stay, also with a limit: `[...messages, message].slice(-100)`            |
| Items changed or removed in a list of items with an `id`  | By item, and inside it by field. An item that was removed does not come back  |
| The same field, number or text                            | **The last one wins.** Two `setState({ count: count + 1 })` may count only one |
| Another change in a list without `id`                     | **The last one wins**, for the whole list                                     |

- **Give the items of a list an `id` that is unique in all servers**, like `crypto.randomUUID()`. Two items with the same `id`, as in `id: messages.length`, are one item: the last one stays.
- **A browser sends the whole list** in `$room.setState()`. If it had not received yet what another person added, that item is lost, as on one server: add items in an action.
- **Start lists as `[]`** and not as `null`: two servers that turn `null` into a list write the whole field.
- **State is JSON**: a `Date` becomes text. `null` inside an object removes the key, also on the first write.

### What runs where

- **`onJoin`, `onLeave` and `onEvent`** run once, on the server the person is connected to.
- **`onCreate` and `onDestroy`** run on each server, because they prepare that instance. What `onCreate` writes to `state` and `meta` counts only on the server that started the room, and the others wait for it. What `onDestroy` writes counts only on the last one. A timer started in `onCreate` runs on every server.
- **`meta` is shared and never goes to a browser**, so a password or a list of banned people set on one server is checked on all. Plain objects, lists, text, numbers, booleans and `null` cross. Anything else, like a `Set`, stays on its server, with a warning. So do the other fields of your class: **a rule in `onJoin` that reads one of them is not the same everywhere.** `meta` is kept in Redis as it is, passwords included.
- **Before `onJoin`, the server gets what the others wrote until then.** A change made to `meta` in a timer, without a `setState()`, may take up to 10 seconds to go out.
- **`maxMembers` counts everybody**, also when people join at the same time on different servers. A limit made by hand in `onJoin`, with `memberCount`, can be passed that way.
- **`join()` is always asynchronous**: await it before you read `room.state`.

### When something fails

- **A server crashes.** The state stays, except what it had not sent yet. Its members count, for `maxMembers` too, for up to 40 seconds (`shareRoomState: { serverTimeoutMs: 30000 }` is the silence after which it is taken as dead). Its `onLeave` does not run: what it would remove from the state stays there. For who is online, use `static presence`. An orderly `shutdown()` runs `onLeave` for everybody first.
- **Redis does not answer.** Writes go on in each server and are put together when it is back. Joining waits up to 2 seconds, once, and goes on with the rules this server knows. When Redis is back, whoever joined in the meantime leaves and joins again (`onLeave`, then `onJoin`) before receiving anything from the others, and is removed if the room no longer accepts them.
- **Redis loses its data.** One of the servers puts the room back. What only another one had received may be lost.
- **The room closes on all servers.** The next one starts from `defaultState`, as on one server. In `onCreate`, `getPersistedState()` returns what it had. If all servers crash and one is back before the time above, the room continues instead.
- **Deploy one server at a time.** A server without the option keeps a state of its own and does not touch the shared one.

### Cost

Nothing, for servers without the option. With it, measured with Redis on the same machine:

- a write is one request, with the writes of a whole action together. Adding a message to a list of 100 moved 1.3 KB through Redis, against 15 KB to save the whole list without the option, and took 0.13 ms of Redis against 0.06 ms;
- on the server, a write to a list of 100 items took 0.20 ms against 0.06 ms, and to a list of 1000, 1.5 ms against 0.4 ms. Other fields cost about the same;
- joining a room took 0.8 ms against 0.2 ms, and a change reached the members of the other server in about 2.5 ms, in a room with 300 people;
- each open room makes one request every 10 seconds on each server.

## Room state kept in Redis

`RedisRoomAdapter` keeps the state of each room for 24 h after its last change. The server does not read it by itself: to continue from there when a room opens, load it in `onCreate`. This works with and without `shareRoomState`; what follows about two servers is for without it.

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
| `{prefix}shared:{class\|plain}:{roomId}`               | `stateTtl` | Hash of a room with `shareRoomState`: log of changes, snapshot, `meta` and servers in it       |
| `{prefix}ch:$shared:{class\|plain}:{roomId}` (pub/sub) |            | Channel of `shareRoomState`                                                                   |

## Another backend

For rooms, implement `IRoomPubSubAdapter`. `shareRoomState` needs its two optional methods, `syncSharedRoom` and `subscribeSharedRoom`: without them the server warns and keeps the room state of each server. For singletons, implement `IClusterAdapter`, exported by `@fluxstack/live`, and pass it in `cluster`. What the servers rely on:

- `claimSingleton` is atomic, and `releaseSingleton` removes only the claim of the instance that calls it.
- `loadState` returns the state while the owner lives, even if it does not change for hours. A mount waits up to 5 s for it, and then fails instead of showing an empty state.
- The handler of `onDelta` receives the `instanceId` of who published.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Failover example](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/cluster-failover) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
