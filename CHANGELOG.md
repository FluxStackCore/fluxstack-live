# Changelog

All notable changes to the `@fluxstack/live*` monorepo are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with the `0.x` convention where minor bumps may include breaking changes.

## [0.16.0]

### Changed

- **Over SSE and HTTP, dragging no longer falls behind on a slow network.** The browser sent one message per round trip, so with 100 ms of network it sent 10 a second and the rest waited in line. Now whatever waited goes together in the next request. Dragging at 60 messages a second with 100 ms of network, each one arrives in about 100 ms instead of 1.5 s. A new client still works with an old server, and the other way around.
- **An action that timed out while still in line is not sent.** It used to run later, so whoever tried again on `TIMEOUT` ran it twice. If it had already left, the client still cannot know whether it ran.
- The limit per connection is 150 messages a second, with 300 saved up, instead of 50 and 100: dragging at the speed of the screen passed it in seconds. `rateLimitMaxTokens` and `rateLimitRefillRate` change it.

### Fixed

- **`liveStripPlugin()` stops the build when server code would go to the browser.** With the components outside `serverDir`, the whole file was in the bundle, with anything written in it, and nothing was said. The error has the file and the option to set.
- **`expressLive`, `fastifyLive` and both `live` take every option of `LiveServer`.** `allowedOrigins`, `components`, `rooms`, the limits and others were ignored without a word in JavaScript: a server with `allowedOrigins` accepted connections from any site.
- The server warns when `publicActions` has a name that is not a method, when two classes have the same `componentName`, and when `componentsPath` does not exist.

### The old names

`@fluxstack/live-react`, `-client` and the others get one last version, which accepts any `@fluxstack/live` from 0.15 on. With the previous ones, updating only `@fluxstack/live` would leave two copies of the library in the project. Update both, or move to `@fluxstack/live`.

## [0.15.0]

### One package

Everything is now in `@fluxstack/live`, with one import for each part (#84):

| Before | Now |
|---|---|
| `@fluxstack/live-client` | `@fluxstack/live/client` |
| `@fluxstack/live-client/testing` | `@fluxstack/live/client/testing` |
| `@fluxstack/live-react`, `@fluxstack/live-vue` | `@fluxstack/live/react`, `@fluxstack/live/vue` |
| `@fluxstack/live-elysia`, `-express`, `-fastify` | `@fluxstack/live/elysia`, `/express`, `/fastify` |
| `@fluxstack/live-redis` | `@fluxstack/live/redis` |
| `@fluxstack/spatial-room` | `@fluxstack/live/spatial` |
| `@fluxstack/live-cli` | the same `fluxstack-inspect` command, and `@fluxstack/live/cli` |

Nothing breaks if you only update: the old names are published with this version, and each one repeats the new entry. It is the same class and not a copy, so old and new imports work together. They get no more versions after this one.

To move, change the imports, remove the old names from `package.json` and keep `@fluxstack/live`. React, Vue, Elysia, Express, Fastify, `ws` and `ioredis` are still yours to install, and only the one you use: a React project does not get Vue.

### Changed

- **react**: `useLiveComponent` and `Live.use()` now run on the `LiveComponentHandle` of the client, the same as Vue and a page without a framework (FluxStackCore/FluxStack#153). Nothing changes in how they are used. After a lost connection the component comes back at once instead of 100 ms later, and `onRehydrate` runs once for each time it comes back, where it used to run twice.
- **react**: `zustand` is no longer used. You can remove it from your project if only the Live needed it.
- **react / vue**: a component refused for lack of access is asked for again when another user logs in or the roles change, and no longer on every new connection, also when another error came in between.
- **fastify**: `fastify-plugin` and `ws` are no longer installed with it.
- **vue**: `useLive` now runs on the `LiveComponentHandle` of the client instead of its own copy of it, so a fix in mounting, resuming or rooms is made once for both. Nothing changes for the app, except that an error thrown by `onRehydrate` goes to the console: before, it was taken as a refusal by the server, and the saved state was thrown away. The bundle of a Vue app grows by about 1 KB (gzip) (FluxStackCore/FluxStack#153).

### Fixed

- **core**: with a singleton in a room, only the first person connected received the events and the state of the room. Everyone who uses the component receives them now, once each, also after the first person leaves, and who arrives later gets the rooms it is already in. What one screen emits with `$room` reaches the other screens of the same component. The singleton is still one member: `memberCount`, `maxMembers` and presence count it once (#83).
- **react / vue**: reading `$room('name:id').state`, one of its fields or `joined` in a screen did not render it again when they changed: the value was right, and the screen kept the old one. Only the presence of a room did that. A component that never reads them is not rendered again.
- **core/build**: a `]` or an `as const` inside `static publicActions`, as in `[...['open'], 'save'] as const`, stopped the build with "cannot be sent to the browser". A list with a declared type (`static publicActions: readonly string[] = [...]`) reached the browser empty (#85).

## [0.14.1]

Update to this version if your site has logins: it fixes three security problems.

### Needs attention when updating

- **react**: two `LiveComponentsProvider` whose `auth` is a function share the connection only when it is the very same function. With a function written inline in each one, they now open one connection each.
- **core**: a browser can no longer emit an event whose name starts with `$` in a room, also in a room without a class or with `clientEvents: '*'`. The answer is `ROOM_DENIED`.

### Security

- **core**: the signature of a state did not cover its `compressed` flag, which comes from the browser. In a component where the user chooses the name of the first field of the state (`this.state[key] = ...`, with an empty `defaultState`), a signed state could be read back as another one, written by the user. Only text in the exact form the server writes is accepted now. Components with fixed field names were not affected. States already signed keep working.
- **react**: a `LiveComponentsProvider` with `auth` as a function that took the place of another one, as when changing pages or accounts, received the connection and the login of the previous one, and never called its own function.
- **core**: in a room without a class, or with `clientEvents: '*'`, a browser could emit the names the framework uses, such as `$sub:join` and `$state:update`, and the handlers of the other members took them for real.

## [0.14.0]

### Needs attention when updating

- **spatial-room**: a room that extends another room of yours with `static spatial` now inherits the fields it does not declare. With `class A extends SpatialLiveRoom { static spatial = { cellSize: 50 } }` and `class B extends A { static spatial = { defaultRange: 2 } }`, `B` has cells of 50; before, it went back to 100. Declare the field in `B` to keep the old value. Rooms that extend `SpatialLiveRoom` directly do not change (#75).
- **core**: with `static $options = { recursiveProxy: true }`, `this.user` is now the same proxy as `this.state.user`, no longer the plain object: `structuredClone(this.user)` throws `DataCloneError`, as `structuredClone(this.state.user)` already did. Changing a large list in place through the short form (`this.items.sort()`) now sends each step and costs what `this.state.items.sort()` costs. Components without the option are not affected (#77).
- **core**: an object passed to `sendBinaryDelta()` without some of its keys now loses them in the browser too, as it already did on the server. Pass the whole object, as with `setState` (#76).
- **core**: a custom `IClusterAdapter` keeps working without changes, with one difference: if `loadState` does not find the state of a living owner, the mount waits up to 5 seconds for it and then fails, where the client used to receive `{}` as the state. `releaseSingleton` must remove only the claim of the instance that calls it. If it copies the answers of forwarded actions field by field, pass on the new optional `notRun` too: without it, an action refused by a server that had just lost the singleton is not tried again (#62, #63, #64).
- **core**: clients of a server that loses a singleton to another no longer receive an `ERROR` with `OWNERSHIP_LOST`. They go on with the instance of the new owner (#63).
- **redis**: the state of the rooms is kept in another key, `{prefix}fields:{roomId}` instead of `{prefix}state:{roomId}`, as a hash with one field per top-level field of the state. Code that reads the key by itself must use `getPersistedState()`. What earlier versions saved is not read, because it could have parts missing: right after the update, `getPersistedState()` returns `null` until the room changes. The old keys expire by themselves, unless you use `stateTtl: 0`. Update `@fluxstack/live` and `@fluxstack/live-redis` together: the new `live-redis` does not load with an older `@fluxstack/live` (#65).
- **express**: with `app.use(live(app))`, the routes of SSE, HTTP long-polling and `httpPrefix` now answer from where that line is, and no longer from the end of the app. Middleware declared after it does not run for them any more: move CORS, sessions, `express.json()` and any check of your own on `/api/live/*` to before it (#72).
- **fastify**: the minimum Fastify declared is now 4.16. Nothing that worked stops working: `@fastify/websocket` 10, which was already required, refuses to register on anything older (#71).
- **client / react / vue**: what the browser writes in a room (`$room(id).setState()`, `room.field = x`) is undone when the server refuses it, and the refusal goes to `onError` / `$error` in every case. Before, the value stayed on that screen, and a write refused by the message limit or by its size said nothing. In a room with a `LiveRoom` class, which only the server writes, the value now shows for an instant and goes back.
- **client / react / vue**: a write in a room replaces each field whole on the screen that made it too, as the server and the other members always did: `setState({ cfg: { a: 5 } })` drops the other keys of `cfg`. Write `{ cfg: { ...room.state.cfg, a: 5 } }` to keep them.
- **client / react / vue**: `setState()` of a room throws when the value is not JSON (circular, `BigInt`). Before, it stayed on that screen and was never sent.
- **client**: an app that calls `connect()` by itself after every failure restarts the count of attempts each time.
- **core**: a singleton sends the value a field has at the end of the tick, as regular components already did. Before, it sent the value at the moment of the assignment. Code that assigns a list or an object and changes it in place right after, in the same tick (`this.state.items = copy; copy[2].done = true` through the state), now sends the change too. Several writes in one action reach the browser as one state change, so an `onStateChange` that counted them, or expected each value in between, sees only the last (#81).
- **redis**: a room that closed and opens again without loading what was saved replaces it, whole, on its first change. Before, the new values were mixed with the ones of the previous room. To continue from there, load it in `onCreate`: `this.setState(await adapter.getPersistedState(this.id) ?? {})`.
- **core / client**: assigning a list with the same content sends nothing, so `onStateChange` does not run in the browser for it. Code that used an equal assignment as a signal (`this.state.items = [...this.state.items]`) needs a field that changes, such as a counter (#82).
- **core** (cluster): each action forwarded to another server makes one more query to Redis, and each singleton of another server in use is checked every 5 seconds. It is what makes a server take over when the owner stops (#63).

### Added

- **core / express / fastify**: `relayRoomEvents: true`, next to `roomPubSub`: `emit()` in a room also reaches the browsers and the `.on()` handlers of its members on the other servers, once each and in the order of the server that sent it. Off by default: without it `roomPubSub` does what it did. `onEvent` runs only on the server that emitted; `.on()` handlers run on every server, one per component. Only events cross: the room state, `memberCount`, `maxMembers` and the join and leave notices remain of each server, events of different servers have no common order, and what is sent while Redis reconnects may be lost. With Redis not answering, joining a room waits up to 2 seconds and goes on. Works with any `IRoomPubSubAdapter` (first step of #59).
- **core**: an `IRoomPubSubAdapter` that keeps the state of the rooms receives what to store in a third argument of `publishStateChange`, `{ values, state, life }` (`RoomStateWrite`), and may have `closeRoom(roomId, life)`. Both are optional: existing adapters keep working, and `$state:update` carries the same as before.
- **core**: `liveServer.closeHttpSessions()` ends the SSE and long-polling sessions (close code 1001) and refuses new ones. `shutdown()` already does it; call it earlier when the HTTP server waits for the responses in progress before it runs your shutdown code. With `FastifyTransport` wired by hand: `app.addHook('preClose', async () => liveServer.closeHttpSessions())` (#71).
- **client**: `RoomManager` takes `sendWrite`, to send a room write the server confirms or refuses by `requestId`. A manager of your own without it works as before: its writes are never confirmed nor undone (#66).
- **core / client / react / vue**: `stateSignature: { renewAsPatch: true }` on the server sends the renewed signed state as a patch over the one the browser already has, instead of the whole state once per second. With a list of 1,000 items and one edit per second, signatures go from 1,654 to 280 KB in the first minute, and to about 42 KB per minute after that. Off by default: without it, nothing changes on the wire or in what is stored. Coming back after a drop, a reload or a deploy works as before, on any server with the same `secret`, also on versions older than this one. In exchange, the record in `localStorage` and the message that resumes a component are uncompressed: about 4 times larger for that list (28 KB to 104 KB), more for text that repeats itself. When the browser has no room for it, the component goes back to the compressed record by itself. Browsers with an older client keep receiving the whole state, and so do encrypted states, states over 512 KB and singletons with an older client connected (#60).
- **client**: `signatureReader` reads renewed signatures, patches included, for your own bindings. `persistState` now returns `false` when the browser did not save the record (#60).
- **core / express / fastify / redis**: `shareRoomState: true`, next to `roomPubSub`: a room is the same on every server. Its `state`, its `meta`, `memberCount`, `maxMembers` and the `$sub:join` and `$sub:leave` notices are shared, and a server that opens the room later starts from what it has. Off by default: without it nothing changes. `setState()` is still synchronous, and no server owns the room: Redis orders the changes, so nothing is handed over when a server stops. When two servers write at the same time, different fields and items added to a list are all kept, items with an `id` are merged one by one, and in the same field the last one wins: two `count + 1` may count one. `onCreate` and `onDestroy` run on every server, but only the first one to open and the last one to close write the state. With Redis down, writes go on and are put together later, and joining waits up to 2 seconds. Use it together with `relayRoomEvents`, and read "Room state between servers" in the README of `@fluxstack/live-redis` before turning it on (#59).
- **core**: `IRoomPubSubAdapter` may have `syncSharedRoom()` and `subscribeSharedRoom()`, which `shareRoomState` needs. Both are optional: with an adapter without them the server warns, and each server keeps its own room state.
- **client**: `LiveComponentHandle` has `rehydrating` and `errorCode`, and takes a fourth argument, `LiveBinding`, with which the package of a framework draws a screen from it. `savedState()` is the record of a component in `localStorage`, in one object (FluxStackCore/FluxStack#153).
- **client**: `handle.setRoom('doc:2')` takes a component to another room, at any moment: the one of the old room leaves, and the state starts over. `PendingFields`, which keeps what was typed until the server accepts it, moved here from the React package, where it was internal (FluxStackCore/FluxStack#153).

### Changed

- **core**: an action that changes a singleton several times sends one message to each connection instead of one per write, and the message is written once for all of them. In a cluster, it is also saved and published once. With 1,000 clients on real sockets, an action with 10 writes went from 10,001 to 1,001 sends, from 30 ms to 4 ms of server CPU, and from 42 ms to 8 ms until everyone had it. An action with a single write sends the same as before and costs 10 to 15% more CPU, because the message now goes through the queue of each connection. The change still arrives before the answer of the action, a value that is not JSON (`BigInt`, a circular reference) still makes the action fail, and the order with `ERROR`, room events and signatures is kept. In a cluster with `deepDiff: false`, two writes of the same object in one tick are still two messages. A server that loses the singleton with a change pending no longer saves or publishes it over the state of the new owner (#81).
- **core**: `setState()` and assignments no longer send an array the browser already has: `setState({ powerups: [...] })` with the same content sends nothing, also for `[]` and for arrays inside objects, and a list whose items have an `id` no longer sends an empty `{"$list":{"len":2}}`. With nothing left to send there is no message, and `onStateChange` does not run in the browser. The comparison is made with the text that was last sent, so changing an item in place and assigning a copy still works, and a list that did change costs what it cost (within 6% from 1,000 items up, and 20 to 50% less on Bun for whole lists at the top of the state). The server keeps the text of each array without `id` that was assigned after mounting, up to 64 KB each. Still sent when equal: the first assignment after mounting, resuming, or someone joining a singleton; arrays over 64 KB without `id` or inside an object; arrays inside a field whose change has more than 8 objects, such as a map of players; what a singleton publishes to the other servers of a cluster; and room state (#82).
- **redis**: with `shareRoomState`, `getPersistedState()` returns the state all the servers have, and `{prefix}fields:{roomId}` is no longer written: the room is in `{prefix}shared:{class|plain}:{roomId}`, `meta` included.

### Fixed

- **core/build**: a field of `static defaultState` with a union type broken over lines, which is how Prettier and Biome write a long one, reached the browser as `0` (`status: 'idle' as | 'idle' | 'queued' ...`), with no error. If the field was in `updatableFields`, the `0` also became the state on the server. The value now arrives. A cast at the end of an array, inside parentheses, in a ternary or before an operator (`[{ k: 1 } as Item]`, `(1 as number) + 1`) no longer stops the build (#69).
- **spatial-room**: a `ChunkRoom` that changed only part of `static spatial`, such as `{ defaultRange: 2 }`, became a 2D room with cells of 100: height was ignored, `getMemberChunk()` returned `undefined` and events reached players many chunks away. The fields left out now come from the class it extends, so it is still 3D with chunks of 16. `setMemberChunk` and `emitAtChunk` use the chunk size of `room.grid` (#75).
- **core**: a key removed from an object with `sendBinaryDelta()` stayed in the browser until the component was mounted or resumed again: in a game, a player who left stayed on the screen. The removed keys now go in a small JSON message right before the binary frame, so the browser sees two state changes in that case. Encoders still receive each changed field whole, without `null`, and the frame format and existing decoders do not change. A change with no removed key sends only the frame, as before (#76).
- **core**: with `recursiveProxy`, nested changes made through the short form (`this.user.name = 'x'`, `this.items.push(2)`) changed the state on the server and never reached the browser. They are now sent, as with `this.state.user.name = 'x'` (#77).
- **core**: a component resumed after a lost connection disappeared from `server.performanceMonitor`: no metrics, no alert for slow actions or repeated errors. After a deploy, no open tab was monitored until it was reloaded. It is now followed under its new id, with the counts starting from zero (#78).
- **core**: the performance metrics filed every accepted `$field` / `$set` write under `(rejected)`, the name for actions that do not exist. It is now `setValue`, the name `wrapAction` already received. Refused fields and unknown actions stay under `(rejected)` (#79).
- **core**: entries of removed components are released: an asynchronous action that ended after its component was unmounted or disconnected left one in memory for good.
- **core / redis**: in a cluster, leaving a singleton and opening it again right away, as when going from one page to another that uses it, brought its state back to `defaultState` and left the instance without an owner in Redis: the next server to open it had a second copy, and the two never agreed again. The mount now waits for the release in progress, and never creates an instance without the claim. A server only removes its own claim. The claim is also given back when saving the state fails or the constructor of the component throws (#62).
- **core / redis**: in a cluster, who opened a singleton that lives on another server could receive `{}` as its state: when nothing had changed for an hour (`stateTtl`), or when two servers opened it at the same time. The owner now renews the saved state together with its claim, and writes it again if Redis lost it or the write failed. A change that arrived while the state was being read was lost until the next change of the field (#64).
- **core / redis**: in a cluster, when the owner of a singleton stopped, or its last client left, a server with clients on it kept pointing to an instance that no longer existed, also for new visitors, and every action ended in `Cluster action timeout`. That server now takes the singleton over with the last state, or follows the server that did, and the open tabs go on with the same component id, in React, Vue and the plain client. After an orderly stop it happens on the next action, or within 5 seconds for a tab that only watches; after a crash, when the claim expires (`singletonTtl`, 30 s). An action that ended in a timeout is not repeated, because it may have run (#63).
- **redis**: `getPersistedState()` returned a room state with parts missing. Changing one field inside an object erased everything else in it, empty lists came back as `{}`, removed items stayed as `null` and integers above 14 digits were rounded. Each field of the state is now saved whole, and the fields of `defaultState` that never changed are saved too. Two servers that change different fields still do not erase each other; in the same field, the last one wins (#65).
- **redis**: in `RedisRoomAdapter.subscribe()`, a second call for the same room did not wait for Redis, a refused subscription was never tried again, and calling the returned function twice removed listeners added in between.
- **express**: an app that handles the `error` event of the HTTP server, to try another port when the one it wants is in use, no longer crashes with an uncaught `EADDRINUSE`. The handler receives the error once; without a handler the process still ends with it (#74).
- **express**: with `app.use(live(app))`, a 404 handler or an SPA fallback at the end of the app answered in place of `/api/live/sse`, `/api/live/http` and `/api/live/stats`, so the transports used when WebSocket is blocked never worked. The routes also answer right after `listen()`: a request that arrives while the `LiveServer` is starting waits for it, and only the live routes wait. After a second `listen()`, requests go to the new `LiveServer` (#72).
- **fastify**: the SSE and HTTP long-polling routes answer with the headers that hooks put on the reply, errors included, so `@fastify/cors` and `@fastify/cookie` work on them. Without the CORS header the browser blocked both transports when the page was on another origin. Headers added in `onSend` arrive too, and the ones the stream depends on (`Content-Type`, `Cache-Control`, `X-Accel-Buffering`) are not replaced by the defaults of a hook (#70).
- **fastify**: `app.close()` finishes while clients are connected by SSE or waiting in a long-poll. It never did, and a deploy hung until the process was killed. The clients receive `event: close` with code 1001, one that reconnects meanwhile gets 503, and one that stopped reading is cut after 2 seconds. `app.liveServer` can still be used in your `onClose` hooks (#71).
- **core**: after `shutdown()`, a client that reconnects by SSE or long-polling gets 503 instead of a new session on a server that is going away (#71).
- **express / fastify**: `/live-client.js` answered 404 when the adapter was loaded with `require()` (#73).
- **core / client / react / vue**: two people writing the same field of a room at once: the one whose write the server processed last, the one that won, kept the other person's value until someone changed the field again. The server now confirms each write to who made it, with what it really applied, and everyone ends with the same value, over WebSocket, SSE and HTTP. While typing, an older value does not come back. Also fixed by it: a write made during `join()` was erased from the screen by the answer, and the second use of a singleton on the same page never saw what the first one wrote. It needs the server and the client of this version: with either one at 0.13.0 or older they work together as before (#66).
- **core**: a message refused for being too large or too deep carries its `requestId`, so the request is rejected at once instead of waiting for its time limit.
- **client / vue**: `unmount()` called while the component was mounting, or coming back from a lost connection, was ignored: it stayed on the server and came back after every reconnection. What the server creates after it is now unmounted there, and no error is reported for a mount the app gave up on, in React too. `mount()` before the answer ends mounted, with a single component (#67).
- **client / react / vue**: `unmount()` followed by `mount()` while the component was coming back from a lost connection, or while there was no connection (React and Vue), starts from scratch, as it already did in every other moment. It brought the old state back. In the plain client and in Vue, `mount()` right after an `unmount()` that was not awaited was ignored. `mount()` called while a mount is on its way now resolves, or rejects, with it, instead of at once (#67).
- **client**: `connect()` after `disconnect()` gave up on the first failure with a finite `maxReconnectAttempts`, or waited about 16 s between attempts without one. It now starts from the first interval, also after `Max reconnection attempts reached`. Called while an attempt was waiting, it left that one behind, and the connection could open again by itself after a `disconnect()` (#68).
- **core**: in a cluster, a singleton that joined a room worked on the server, but the browser received nothing from that room: no events, no state, and no error. It happened with a single server too, as soon as `cluster` was on. The component got its final id only after its constructor had run, and the rooms kept the first one, which the browser does not know. It is now created with the final id, also when a constructor or a class field joins the room, and when a server takes over the singleton of another (#80).

## [0.13.0]

### Needs attention when updating

- **core**: a component without `static updatableFields` no longer accepts writes from the browser. Before, every field of `defaultState` was writable: `PROPERTY_UPDATE`, the inherited `setValue` (`$field`, `$set`) and the initial state sent on mount (`Live.use(X, { initialState })`). In each component, write `static updatableFields = ['name', 'email'] as const` with the fields the screen writes, `static mountFields = ['username'] as const` for the ones it only sends when mounting, or `static updatableFields = '*'` to keep every field of `defaultState` writable as before. To find them all at once, start the server outside production: one warning lists every component that has state and neither list (`[live] No 'static updatableFields' in: A, B`); `static updatableFields = []` takes a component that only changes through actions out of it. A refused write answers `PROPERTY_REJECTED` with the line to write and, in production, is logged once per component and field (only for fields of `defaultState`, 200 lines at most), and a value dropped on mount is warned once per field (FluxStackCore/FluxStack#169).
- **client / react / vue**: the `delta` given to `onStateChange(state, delta)` in the browser may carry `{ $list: { del, set, order, len } }` where it carried an array. The `state` argument is unchanged. `$list` is now a reserved name for a state field.
- A client that merges `STATE_DELTA` by itself keeps receiving whole lists, as long as it does not send `listOps: true` when it mounts.
- **client / react / vue**: `presence` and `onPresence` are now names of the room handle (`$room(id)`). A room state field called `presence` is still read by `$room(id).presence` while the room does not keep presence, but its type is now the list of people: read it as `$room(id).state.presence`.
- **core**: a component with a method called `onAuthChange` now has it called by the framework when the login of the connection changes, and it can no longer be an action.

### Added

- **core / client / react / vue**: presence, who is in a room (#51). `static presence = true` on a `LiveRoom`; `this.$room(DocRoom, id).presence.set({ name, typing })` and `.presence.list` in the component; `$room<DocRoom>('doc:1').presence` in the browser, `[{ id, tabs, me, name, typing }]`, which renders the screen again when it changes. One entry per person, with the number of tabs; a visitor who is not logged in is one person per tab. A connection that drops stays in the list for 5 seconds (`static presence = { graceMs }`), so coming back produces no event, also for visitors who are not logged in. Only members of the room receive it. It is not part of `room.state`, only what changed travels, and changes within 50 ms go together: with 500 people in the room, joining costs one list of 26 KB for who joins and 83 bytes for each of the others.
- **redis**: presence crosses servers: with `roomPubSub`, everyone sees who is on every server, and dropping from one and coming back through another is still one person. Room events and state still do not cross.
- **core**: `onAuthChange()` in a component runs after the connection logs in, logs out or has its user updated, with the new `this.$auth`. Use it to write in the presence the name of the new user: what the previous one had is erased.
- **client / vue**: rooms without React. `handle.room<ChatRoom>('chat:lobby')` in `LiveComponentHandle`, with `handle.onRoomEvent()`, and `room<ChatRoom>('chat:lobby')` in the return of `useLive`, where `presence` is reactive.
- **core / client / react / vue / cli**: a list whose items all have a unique `id` travels as operations instead of the whole list, with no new API: `this.state.messages = [...this.state.messages, message]` sends the new item only. With 1,000 chat messages, adding one costs 207 bytes instead of 93,958, editing one 155, removing one 113, reversing the list 4,009. The comparison is made against what was last sent, so changing an item in place and reassigning a copy of the list (`items[3].done = true; items = [...items]`), `push()` and `sort()` followed by a reassignment keep working. Lists go whole, as before, when an item has no usable `id`, when more than half of the list changed, for lists inside objects, for room state, for singletons in a cluster, and while any client attached to the component is older than 0.13.0 (#50).
- **core**: `static stateVersion = 2` on a component. Raise it when a field of the state changes type or meaning. A signed state of another version is no longer resumed: the open tab, and a reloaded page that kept the state in `localStorage`, mount the component again from `defaultState` instead of failing every action. A singleton restarted, or taken over by another instance of a cluster, with another version also starts from `defaultState`. Declaring it for the first time drops the open states once; components without it behave as before (#56).
- **core**: `registry.publicSingletonState(name)` returns the current state of a singleton that any visitor may mount, or `null` when nobody has it mounted. In a cluster it also answers on an instance with no client of that singleton. It throws for a component that is not a singleton or that asks for login. Meant for the first HTML of a page (FluxStackCore/FluxStack#117).
- **core / client**: `COMPONENT_SYNC` asks the server for the whole state of a component again (`clientMessages.sync(componentId)`). The clients send it when a list operation does not fit what they have (another list, `null`, an object), instead of rendering a list with holes; a burst of such operations sends one request (`stateSync`, exported by the client), repeated every 5 seconds until the state arrives.
- **core**: a component that sends state by itself (`this.emit('STATE_DELTA', ...)`) keeps working with lists as operations: the next change of each list goes whole.
- **client**: `@fluxstack/live-client/testing`. `testLive({ components, rooms })` starts a real `LiveServer` in memory and connects real clients to it, with no browser and no ports: `live.connect({ user })`, `client.mount(Component)`, `await component.call('action')` (the state has arrived when it resolves), `component.events`, `client.drop()` and `goOffline()` / `goOnline()` for connection loss, `live.transport` for a screen under test. Works in Vitest and `bun test` (#53).
- **client**: `LiveComponentHandle.onMount(callback)` runs on the first mount and on every resume, with the new component id. `RoomManager` takes `onEvent`, which sees every room event that reaches the component.

### Changed

- **react**: `$ready` stays `true` after the server refuses an action or a field. It was `$status === 'synced'`, and `$status` stays in `'error'` until the next accepted write, so a form that disabled its buttons with `$ready` was stuck after the first refusal. It is now `true` whenever the component is mounted. `$status` did not change.
- **core**: `static updatableFields` is enough for the browser to write a field. The inherited `setValue`, used by `$field` and `$set`, no longer has to be in `publicActions`; it is still refused for every other field, with the line to write. `onAction`, `actionRateLimit` and `actionSchemas` apply to it as before. Components that list `setValue` keep working, and a `setValue` of your own is a regular action: it needs `publicActions`.
- **client**: `component.set()` of `testLive` sends what `$field` sends. It used another message, so a test passed on a component whose fields the page could not write.
- **core**: the `PROPERTY_REJECTED` message and the warning for a value dropped on mount name the component, the field and the line to write in the class, with the fields the list already has: `static updatableFields = ['name', 'email'] as const`. `registry.undeclaredClientWrites()` returns the components listed by the start-up warning.
- **client / react / vue / cli**: one function applies a state change from the server: `applyDelta(target, delta)` and `applyDeltaInPlace(target, delta)`, exported by `@fluxstack/live-client`. The five copies that existed are gone; nothing changes in behavior. `@fluxstack/live-cli` now depends on `@fluxstack/live-client`.

### Docs

- Optimistic updates are a recipe, not an API: React's `useOptimistic` over `Live.use`, with the guess written as the value to show. Rollback when the server refuses comes from React. See `specs/04-client-react.md` §1.8.3 (#52).

### Fixed

- **core/build**: a build of an SPA project no longer deletes the generated stubs of a dev server that is running, or of another build at the same time. The dev server answered `Could not load .live-stubs/X.js` until it was restarted.
- **client / react**: a `sendBinaryDelta()` that reached the browser before the component was registered there was lost, and the field stayed old until its next change. It now waits with the other messages, in order. In the plain client, `setBinaryDecoder()` can be called before mounting, and should be.
- **client / react**: right after a component mounted or came back from a lost connection, the state of a room could go back in time and stay there. A change that arrived before React registered the component was applied first, and the older state sent on joining was put over it: someone stayed "typing" on one screen only. Messages kept for a component are now delivered in the order the server sent them, also when the same singleton is used twice on the page (#51).
- **react**: a field typed again while its previous value was still being refused left that refusal in `$error` for good, even with the new value accepted.
- **react / vue**: a component unmounted because the user lost a role comes back by itself when the role is given back (`refreshAuth`). It stayed in `AUTH_DENIED` until the page was reloaded, because the retry looked only at who is logged in. The retry is a normal mount: the server checks `static auth` again.
- **client**: with 7 or more tabs of a site open over HTTP/1.1, the tabs after the 6th never loaded: each tab on SSE or long-polling holds one of the 6 connections the browser allows per site. Now at most 4 tabs keep the streaming connection and the others connect by WebSocket, which is not counted. It applies when the browser has the Web Locks API, unless the page is known to have come over HTTP/2 or 3; `http1TabLimit: false` turns it off. Over HTTP/2 nothing changes, and that is still the setup to use in production (#57).
- **core**: an action refused before it ran (not in `publicActions`, blocked name) left a rejected promise without a handler for an instant. Nothing was lost, but `bun test` fails the running test when it sees one.

## [0.12.2]

Not published: it came out with 0.13.0.

### Security

- **core**: the log could be forged. A line break in the name of a component, action or room, which come from the browser, wrote whole lines of its own in the server log. Each record is now one line, with line breaks and control characters visible (`\n`). Asking for a component that does not exist writes one short warning, without the stack.
- **core**: with two components of the same page in the same room, one of them leaving (`$room(id).leave()`) made the server forget that the browser had asked for that room. After a logout the other one stayed in it, receiving its events, although `authorizeRoom` refused the new user.
- **core / client**: the last login or logout asked for is the one that counts. Over WebSocket, a logout asked for while a slow login was being checked finished first, and the login came back over it. In every transport the client kept the credentials of that login and used them on the next connection.

### Added

- **core**: `LiveServer({ logger: { info, warn, error } })` sends the log of the Live Components to your logger instead of `console`.
- **core**: `LiveServer({ wrapAction })` wraps every action, to measure it, report its errors or give it an `AsyncLocalStorage` context: `wrapAction: ({ component, action }, run) => run()`. An action name that is not in `publicActions` arrives as `(rejected)`.
- **core**: `LiveServer({ onRefused })` tells the server when a mount, an action or a field write from the browser fails or is refused, with the error code, the component and the action or field. Meant for development tools.

### Changed

- **core**: a name in `actionAuth` or `actionSchemas` that is not in `publicActions` is an error when the component is registered. It used to be ignored, and the action stayed without the rule (#58).
- **core**: `$room(id).setState()` called from an action now reaches the component that called it (#55). `emit()` still skips it, unless you pass `{ includeSelf: true }`.
- **core**: "Provider registered" is only logged with `LIVE_LOGGING` on.

### Fixed

- **core**: `onDisconnect`, `onClientLeave` and the `onDestroy` of an empty room, when called by a timer, ran inside the `AsyncLocalStorage` context of another request: the first one that opened an HTTP polling connection, or the last one that left the room.
- **core/build**: deleting the components folder left the generated registry importing its files, and the server did not start. It is now regenerated empty.
- **core/build**: a `defaultState` that reads `process`, `Bun`, `Buffer`, `require` or `globalThis` passed the build and broke the page in the browser. It now fails the build with the reason (#48).
- **core**: over WebSocket, with an asynchronous `authorizeRoom`, `join()` followed by `leave()` left the component in the room. The messages of a component to a room now run in the order they were sent, as over SSE and HTTP. Whoever comes back after a disconnection no longer finds a room with `maxMembers` full because of its own previous connection.
- **client / react / vue**: after `reconnect()`, or a lost heartbeat, `$auth` went on showing the previous user when the new connection had no login, for example because the session had ended. `disconnect()` now clears it.
- **core / react**: `$onBroadcast` also received what was said in the rooms of other components of the same page, and once for each component of the page in that room.
- **client**: the resumed state was lost on screen when `onMount` took more than 5 seconds or changed the state more than 32 times: after reloading the page the component showed its initial state.
- **client**: over SSE, a change in the state of a room that arrived together with the answer of `join()` was erased by that answer, and the browser stayed behind until the next change of the field.
- **core**: with the server at `maxConnections`, SSE and HTTP answered 403, which the client takes as a refused origin: it gave up until the page was reloaded. The answer is now 503, and it tries again, as it already did over WebSocket.
- **core**: a singleton that talks to one room per user (`this.$room(id).emit()`) kept in memory something of every room it ever used.
- **core**: a POST that finished arriving after its SSE or HTTP connection was gone left a rate limiter in memory for good.
- **client**: back to the tab, or with the network back, a connection that had died without a close event (a phone in the pocket) kept `connected: true` for up to 2 minutes: over SSE the actions still ran on the server and the screen did not change. The client now checks at once, and also when a request times out: if nothing arrives in 5 seconds, it reconnects.

## [0.12.1]

Not published: it came out with 0.13.0.

### Security

- **core**: `this.$room(VipRoom, id)` with a class missing from `LiveServer({ rooms })` opened a room without a class: `onJoin` never ran, and anyone could enter and listen. The class is now registered on first use, with a warning; open rooms that already had its ids are closed and the browsers in them receive `ROOM_LEFT`. Two different classes with the same `roomName` throw an error. **What to do:** still list every class in `rooms`: before the first use, and in each server of a cluster, the server does not know that those ids are protected.
- **core**: a `roomName` with a colon (`game:table`) was never matched to its class, with the same result.
- **core**: after a logout, an action could still speak in the `room` of the mount with `this.$room.emit()` and `setState()` if the component had used `$room` before, although it had left the room. It now throws `ROOM_DENIED`, and `this.$room.state` is empty, until a user accepted by `authorizeRoom` logs in.

### Added

- **core**: `liveServer.refreshAuth(where?)` checks again the login of the open connections, with the new optional `refresh(context, usedAt)` of the auth provider that accepted it. Call it when a session ends or the roles of a user change: components the user may no longer see are unmounted, the others get the new `$auth`, and the browser receives an `AUTH_RESPONSE`. Before, a connection kept the user it had at login until it closed.

### Fixed

- **core**: after a logout and a new login, a component mounted with `room` stayed out of its room for good, and `this.$room` threw "is a LiveRoom and cannot be the default room". It now goes back to the room when `authorizeRoom` accepts the new user, and the client receives `ROOM_JOINED`. A component that had already left the room does not go back.
- **core**: a room joined by an action was left on logout if another component of the same page had asked for the same room from the browser.
- **core/build**: `static publicActions = [...Base.publicActions, 'x']` failed the build also when `Base` is a component of the same file, which worked in 0.11. `defaultState` accepts the same now.
- **core**: a field cleared with `this.state.error = undefined` came back with its value of `defaultState` after a reconnection. The resumed component has `null` in it, as the browser already had.
- **core**: taking an item out of a long list of the state (`this.state.items = this.state.items.slice(1)`) copied every item that changed position (5,000 items: 6 ms, now under 2 ms). They already belong to the state and are kept. Items that come from outside the state are still copied.
- **react**: `$ready` stayed `false`, and `$error` on screen, after everything was fine again: a value refused by the server and then corrected, a connection lost while a field was being sent, or a resume that timed out and worked on the next connection.
- **react**: text refused with `RATE_LIMITED` waited for the next action or key. It is now sent again after 1, 2, 4, 8 and 16 seconds.
- **react**: `autoMount` changing from `false` to `true` (a panel that opens) did not mount the component any more. Changing to `false` does not unmount it.
- **client / react / vue**: with `auth` as a function, or a login that takes long, components mounted before it: `onMount` saw an anonymous user and protected ones were refused with `AUTH_DENIED` first. The mount now waits for the login in progress, automatic or from `authenticate()`, for up to 5 seconds, as resuming already did.
- **client / react / vue**: `authenticate()` called before the connection opened (in a `useEffect` when the page opens) or interrupted by a disconnection returned `false`, as if refused, and the credentials were lost. The login now happens on the next connection and the promise resolves with the server's answer. It resolves with `false` if the connection is destroyed or gives up reconnecting, or after `authenticate({})`.
- **client**: in Node.js 22, where a WebSocket that fails to open reports `error` without `close`, the client gave up after the first failed attempt and never came back when the server did.
- **fastify**: `ws` was imported but not declared, so the package did not load with Yarn PnP or pnpm without hoisting.
- **core**: `zod` is no longer a peer dependency. Nothing imports it, and projects with Zod 3 could not install the package. **What to do:** if you import `zod` without listing it in your `package.json`, add it.
- **client / react / elysia / cli / spatial-room**: the tests no longer go in the npm package.

## [0.12.0]

### Security

- **core**: **breaking** — uploads are off until a component asks for them. `FILE_UPLOAD_START` needs the `componentId` of a component mounted on the same connection (so `static auth` applies) whose class declares `static upload = true`, or `{ maxSize, types }`. Before, any anonymous connection could store files, even in applications without uploads. **What to do:** add `static upload` to every component that receives files; without it the answer is `UPLOAD_DENIED` and says so.
- **core**: anonymous uploads also count against a quota per IP (`fileUpload.maxBytesPerIp`, 500 MB a day), so reconnecting no longer resets it. New limits for uploads in progress: `maxActiveUploads` (1000), `maxActiveUploadsPerClient` (100, per user or IP) and `maxActiveBytes` (1 GB); an upload that receives nothing for `chunkTimeout` (30 s) gives its place to another when a limit is reached. Simultaneous requests can no longer pass the same quota together, nor write the same file twice.
- **core**: an upload whose name ends in `.html`, `.svg`, `.xml` or similar must declare the matching type. A `photo.html` sent as `image/png` passed a component that only accepts `image/*`, and whoever served the folder would open it as a page.
- **core**: the initial state a browser sends when it opens a room without a class loses the fields that start with `$`, as `setState` already did.
- **core / elysia / express / fastify**: over SSE and HTTP the address of a connection is the one of the socket. Before it was the `x-real-ip` header, which any client can send. **Behind a proxy**, every visitor shares the proxy's address: pass `getRemoteAddress(request, socketAddress)` in `sse` and `http` to read the header your proxy overwrites, or raise `maxBytesPerIp`.

- **core**: **breaking** — the initial state sent on mount follows `updatableFields`, like every other write from the browser. Before, a forged mount could set `isAdmin` or `credits`. Fields that are not in `defaultState`, or that start with `$`, are dropped. The mount is not refused; in development the server warns once per field when it drops a value different from the default. **What to do:** if a component has `updatableFields` and receives other fields through `initialState` (`Live.use(Chat, { initialState: { username } })`), list them in the new `static mountFields = ['username']`. Resuming a signed state after a reconnection does not change.

- **core**: logging out, or logging in as someone else, reaches the components already mounted. Those whose `static auth` refuses the new user are unmounted (a singleton only loses that connection) and their uploads are cancelled; the others see the new user in `this.$auth` and `this.userId`. Before, they went on running actions as the previous user. Messages sent after the login wait until the check ends. **What to do:** nothing, unless a component keeps data of the user in its state or in `$private` and has no `static auth`: it stays mounted, now with the new user, so check `this.$auth` in each action instead of remembering who mounted it.
- **core**: the same check covers rooms. After a logout or a change of user, the server asks `authorizeRoom` again for the rooms the browser asked for (`$room(id).join()` in the browser, or `room` on mount) and leaves the refused ones; the client receives `ROOM_LEFT`, which 0.11 clients already understand. Before, the connection went on reading and writing in the room. Rooms joined by an action (`this.$room(...).join()`) are a decision of your server and are not checked again: leave them there if they depend on who is logged in.
- **core**: the signed state keeps the user who wrote it as its owner, so whoever logs in next cannot resume it.
- **client / react / vue**: a component unmounted this way goes back to its initial state, reports `AUTH_DENIED` and mounts again when a user who may see it logs in. In the protocol it is an `ERROR` with `code: 'AUTH_DENIED'` and `unmounted: true`.

- **core/build**: `liveStripPlugin` only replaced components imported with `@server/live/` by a file under `client/`. Imported from a folder shared with the server, by a relative path, or with `@server` declared in Vite's `resolve.alias`, the server class went into the browser bundle without a warning. Now every component of the live folder is replaced in the browser environment. Files of that folder without components are not affected.

- **core**: mounting with the `room` of a `LiveRoom` class (`Live.use(X, { room: 'vip:1' })`) did not enter the room, but received what other components said there with `this.broadcast()` and `emitRoomEvent()`, and could speak too. Now only components the server put in the room take part. **What to do:** if a component uses these two with a room that has a class, join it first: `await this.$room(Vip, '1').join()`. Rooms without a class do not change.

### Added

- **core**: `static mountFields` lists the fields the browser may set only while mounting, besides `updatableFields`.
- **core**: `fileUpload.publicPath` is the public address of `uploadsDir` in the returned `fileUrl` (default `/uploads`, as before).
- **express / fastify**: the helpers accept `fileUpload`.
- **client**: `ChunkedUploader.setComponentId(id)`.
- **client / react / vue**: `auth` and `authenticate()` accept a function, sync or async, called on every connection. Credentials that work only once (a signature with a nonce) or expire were refused after a reconnection, and the person became anonymous without notice. A refused automatic login now warns in the console.
- **react**: the `auth` prop of `LiveComponentsProvider` is followed: a token that arrives later, changes or goes away switches the user of the open connection. **vue**: the same with a `ref` or `computed`. **client**: `connection.setAuth(auth)`.
- **client**: custom transports may call the optional `onSendFailed(data, error)` when a frame was not delivered.

### Changed

- **react**: **breaking** — `$sync()` rejects when the server refuses a value or when there is no mounted component to receive it. Before, it resolved anyway and the action called next ran with the old value. **What to do:** call it inside the `try` of the action.
- **react**: fields waiting for the debounce, or that already lost focus, are sent before any action you call. `syncOn: 'blur'` sends right away, and `debounce` is no longer added to a second 150 ms wait.
- **react**: `$unmount()` keeps the component unmounted, even after a reconnection, until `$mount()`; before, it came back by itself. `autoMount: false` waits for `$mount()`; before, it mounted on connecting. `$mount()` also retries after a failure.
- **react**: `$callAndWait()` rejects on every refusal, and its type says so. Only `REHYDRATION_REQUIRED` still resolved.
- **client / react / vue**: mounting and resuming wait 10 seconds in all of them. Before, React gave up on resuming after 2 and on mounting after 5.
- **client**: the wait before reconnecting is drawn between half and one and a half times the interval, so clients do not all return in the same instant after a server restart. The interval goes back to the first one when the server answers, no longer when the connection opens.
- **client**: cancelling an upload calls `onError('Upload cancelled')` right away, once. Once the whole file was sent, `cancelUpload()` does nothing.
- **core**: over SSE and HTTP, the server answers the POST (204) when it accepts the message, no longer when the action ends. Each component has its own queue on the server: an action that never ends blocks only its component, not the whole page, and two actions of the same component still never run together. Login, logout and unmount keep their place in the order. At most 100 messages wait per component; beyond that the call fails with `RATE_LIMITED`. A login or logout waits up to 2 seconds for the actions before it; what is still in the queue then is refused with `AUTH_DENIED` and never runs as the new user. 0.11 clients work without changes. With slow actions a page can now reach the message limit (`rateLimitMaxTokens`), as it already could over WebSocket.
- **core**: the component state, in `this.state.x = value`, `setState` and `static defaultState`, and the room state keep a copy of the plain objects and arrays they receive. Functions, class instances, `Date` and `Map` are still kept by reference. **What to do:** code that changed an object after assigning it (`this.state.form = form; form.x = 1`) must change it before, or use `setState`.

### Fixed

- **core/build**: `static publicActions = [...Base.publicActions, 'x']`, or with a constant, was copied to the browser as it was and the page broke with `Base is not defined`. The build now fails and says which field to write inline, as it already did for `defaultState`.
- **core**: data of one user could reach another. Assigning a shared constant (`this.state.form = EMPTY`) kept the constant itself in the state, and the next `setState` wrote into it, so whoever reset the form next received what the previous user had typed. The same happened with the initial state of a room without a class.
- **core**: assigning the same object again after it had changed (`this.state.score = room.state.score`) was dropped and the browser stayed behind.
- **core**: one browser could lock a room without a class. A change that took the state over the limit of 10 MB was refused but stayed in the state, so every later change by anyone was refused too. The size is now checked before writing, and changes that shrink the state always pass.
- **core**: a field cleared and set again in the same action (`this.state.selected = null; this.state.selected = { id: 2 }`), or a key removed and created again, kept the old keys in the browser.
- **core**: clearing a field with `this.state.error = undefined`, or `this.state.user = { ...user, phone: undefined }`, never reached the browser, which kept the old value. The browser now receives `null` for the field, and loses the nested key. `setState({ x: undefined })` still ignores the field: use `null`.
- **core**: a value that is not JSON, such as a `BigInt`, made the connection lose every message of that moment, from any component. Now only that message is lost.
- **core**: `sendBinaryDelta` could arrive before changes made earlier in the same action and be undone by them in the browser. If the encoder throws, the state no longer changes.
- **core**: room events and state changes sent together keep their order.
- **core**: `onRoomJoin(roomId)` and `onRoomLeave(roomId)` were documented but never called. They now run once for each time the component joins or leaves a room, from the server, the browser or the `room` of the mount. When the component is unmounted or the connection is lost, `onRoomLeave` runs before `onDestroy`. **What to do:** if a component already has these methods, check them: they start to run.
- **core**: over SSE and HTTP, sending an event to a large room spent most of its time encoding base64 (500 members, 20 KB: 209 ms, now 4 ms).
- **core**: a message refused with `RATE_LIMITED` did not say which one it was, and the call in the browser waited 10 seconds for a timeout. It now fails at once with that code.
- **elysia / express / fastify**: a WebSocket client that stopped reading lost messages without a warning (Elysia) or made the server keep them all in memory (Express, Fastify). With 16 MB waiting the connection is now closed with 1008, and the client reconnects with the current state.
- **core**: `LiveRoom.onEvent` never received `ctx.session` and `ctx.userId`, promised in its type.
- **core**: `BinaryStateCodec` corrupted the fields after a text of more than 65,535 bytes and turned `null` into `"null"` or `0`. `encodeDelta` now throws and names the field; send it with `setState`.
- **core**: a page left open for more than 30 minutes without changes lost its state in the first short disconnection ("State expired"). The signed state is now renewed at half of `maxStateAge`, even without changes.
- **core**: with `rotationEnabled` and `encryptionEnabled`, no state signed before a key rotation could be resumed, although its signature was still accepted.
- **core** (cluster): whoever opened a singleton that lives on another server could receive an incomplete state, and could not write its fields (`$field`, "Component not found"). Writes now go to the owner, with the same `updatableFields` rule; all servers must run this version for that.
- **core**: a singleton could not join any room after the connection that created it left ("Connection is closed"), and stopped receiving events of the rooms it was in. Its rooms now move to another of its connections.
- **core**: `broadcast()` stopped reaching anyone after a reconnection: the resumed component was never linked to its room.
- **core**: with `recursiveProxy`, changing an item after `this.state.items = this.state.items.filter(...)` threw "could not be cloned".
- **react**: typed text was lost or went to the wrong place. Changing `room` wrote the text of one room into the other; leaving the page during the debounce dropped it; a connection lost while sending erased it; text sent after a `reset()` action brought the old value back.
- **react**: changing `room` while offline could resume the new room with the state of the old one. A room the server refuses no longer shows the data of the previous one.
- **react**: with `syncOn: 'blur'`, undoing an edit froze the field, which ignored the server from then on. A value corrected by the server appears in the field at once, and `$dirty` goes back to `false`.
- **client / react / vue**: a server that takes long to resume a component no longer costs the state, nor leaves two of them running. An answer that arrives after the deadline unmounts the component on the server.
- **client**: cancelling an upload did not stop small files, nor the first one when another was chosen right after.
- **client**: an error in a component's callback discarded the remaining messages of the batch, including those of other components, and was reported as "Failed to parse message". It now goes to the console.
- **client**: over SSE and HTTP, a lost POST left the page dead while showing "Connected". A network failure, a lost session or a 5xx now closes the connection, and the reconnection picks up where it was. A definitive refusal (413 and other 4xx) rejects only its own request, at once, instead of after 10 seconds as `TIMEOUT`.
- **client**: logging out while offline logged in again with the old credentials on reconnecting.
- **react**: `await` on a component never finished, and `JSON.stringify` gave `{}`; both also called the server.
- **react**: each page with a `LiveComponentsProvider` left a dead connection attached to the window.
- **vue**: with `autoMount: false`, a dropped connection left the component marked as mounted and unusable.
- **vue**: items removed from a nested object survived a full state update.
- **core**: a connection lost while an asynchronous `authorize`, `authorizeRoom` or the cluster was answering left a component running on the server forever, with its `onMount` timers. The mount is now abandoned, and a singleton claimed in the cluster is released.
- **core**: memory that was never released: the metadata and metrics of each unmounted component, the action rate limit of every connection that had passed by a singleton, and the time of every action ever run. The monitor now keeps the last 100 times of each action (`actionCount` and `renderCount` keep the totals) and groups refused action names, which come from the client, under `(rejected)`.
- **vue**: a component refused for lack of login never tried again after the login.
- **react**: a component refused to one user was not tried again when another one logged in without logging out first.
- **react**: `useChunkedUpload` and `useLiveChunkedUpload` kept the component id and the callbacks of the first render, before the component was mounted: the upload was sent without a component and the server component was never told that it had finished.

## [0.11.1]

### Fixed

- **core**: a connection lost up to one second after a component joined or left a room brought it back with the previous rooms: the signed state the client resumes from was renewed only once per second. Joining and leaving now renew it right away.
- **core**: test files next to the components are no longer loaded in development.
- **core/build**: a component that extends a base class of the project (`class Panel extends PanelBase`) was left out of the production registry and of the browser stubs, without a warning.

## [0.11.0]

Security audit fixes, pluggable transports and an SSE transport. All `@fluxstack/live*` packages aligned at 0.11.0 (some were still at 0.9.0 and depended on `^0.9.0`, which does not accept 0.10.x).

### Security

- **core, elysia, express, fastify**: the `httpPrefix` routes (`/stats`, `/components`, `/rooms/:roomId/messages`, `/rooms/:roomId/emit`) answer 403 unless the new `authorizeHttp(request)` option accepts the request. Before, anyone could list room and component ids and publish into any room, password-protected ones included. **Breaking** if you call them: pass `authorizeHttp`.
- **core**: the `room` sent on mount goes through the auth provider's `authorizeRoom`, like `ROOM_JOIN`; a refusal answers `AUTH_DENIED`. It no longer enters rooms backed by a `LiveRoom` class: join those from the server.
- **core**: **breaking** — in rooms backed by a `LiveRoom` class, browsers can only emit the events listed in the new `$options.clientEvents`; without it, none (`'*'` allows any). Before, any member could forge the events your server emits. Rooms without a class are not affected.
- **core**: `setValue` called by the client follows `updatableFields`, like `PROPERTY_UPDATE`. Before, listing it in `publicActions` opened every field.
- **core**: `CALL_ACTION`, `PROPERTY_UPDATE` and every room message now require the target component to belong to the calling connection. Before, any client that learned a `componentId` (they leak through room broadcasts) could run actions, write state or emit/leave rooms as another user.
- **core**: `static actionAuth` is evaluated against the **caller's** connection auth, not the component's `$auth`. In singletons the latter belongs to whoever mounted first, so every later client inherited those permissions. Cluster-forwarded actions now carry the caller session (`ClusterActionRequest.callerSession`).
- **core**: client-supplied `userId` is ignored on mount/rehydrate; `component.userId` and `ws.data.userId` come only from authentication.
- **core**: uploads are bound to the connection that started them; `totalChunks` is computed server-side; chunk size and total bytes are capped; quota applies per connection when anonymous; uploads are cancelled on disconnect; `FILE_UPLOAD_START` requires a component owned by the connection.
- **core**: `MAX_MESSAGE_SIZE` lowered from 100MB to 4MB and configurable via `maxMessageSize`; binary frames are size-checked too. Elysia adapter sets `maxPayloadLength` (default 4MB).
- **core**: `actionRateLimit` buckets are per connection, so one client cannot exhaust a singleton's limit for everybody.
- **core / elysia**: a WebSocket frame such as `1`, `true` or `null` no longer kills the process; it is answered with `INVALID_MESSAGE`. Message and close handlers never reject.
- **core**: going over `maxConnections` closes the extra connection with code 1013 instead of throwing (which crashed Node on Express/Fastify).
- **core**: mount props can no longer shadow component members. A client could send `{ $auth: ... }` to forge `this.$auth`, or disable `onAction`. The `this.field` shortcut now exists only for keys of `defaultState`.
- **core**: signed state is bound to the logged-in user. Rehydrating it as another user, or logged out, is refused and the component mounts from scratch.
- **client / react / vue**: saved state is keyed by component, room, user and initial state (`persistenceKey`), not only by component name. `<Item id=1>` and `<Item id=2>` used to restore each other's state. New `persistKey` option for when the initial state changes on every load.
- **core**: props sent on mount are ignored for singletons; the first visitor used to define the state everyone sees. The state starts from `defaultState` (or from the state saved by the server).
- **core**: `COMPONENT_UNMOUNT` only unmounts components of the calling connection. Before, knowing an id was enough to destroy another user's component.
- **core**: msgpack decoder rejects nesting deeper than 64, container counts larger than the remaining buffer, and drops `__proto__`/`constructor`/`prototype` keys.

### Added

- **core**: `LiveServer({ sse: true | SseTransportOptions })` — Server-Sent Events + HTTP POST transport served by `SseConnectionHub` (Fetch API only). See `specs/07-transports.md`.
- **core**: `LiveServer({ http: true | HttpPollingTransportOptions })` — plain HTTP transport (long-polling + POST, `HttpPollingHub`), the floor that works on any network.
- **client**: `HttpPollingClientTransport`; `transport` accepts an ordered list (e.g. `['sse', 'http']`) and `'auto'` is now `['websocket', 'sse', 'http']`; SSE `openTimeoutMs` so buffered streams fall through.
- **core**: `LiveTransport.registerRawRoutes(routes)` and `RawHttpRoute` for HTTP-based transports; `handleNodeWithFetch` / `nodeToFetchRequest` / `writeFetchResponse` bridge for Node `http` adapters.
- **elysia / express / fastify**: implement `registerRawRoutes`.
- **client**: `ClientTransport` interface with `WebSocketClientTransport` and `SseClientTransport`; `LiveConnection({ transport: 'websocket' | 'sse' | 'auto' | factory, sseUrl })`; `LiveConnectionState.transport`; `getTransport()`.
- **react**: `LiveComponentsProvider` accepts `transport` / `sseUrl` and exposes `transport` in context. Vue passes the options through.
- Actions receive the caller as a second argument: `method(payload, { connectionId, auth })`.

### Added (continued)

- **core/client/react/vue**: signed state is renewed (throttled, `stateSignature.renewInterval`, default 1000 ms) via `STATE_SIGNATURE`, so rehydration resumes the latest state instead of the mount state. Vue now rehydrates too (`persistState`, `onRehydrate`).

### Changed

- **elysia**: the HTTP, SSE and long-polling routes carry summary, description and tag to Swagger.
- **tooling**: Biome lints and formats the monorepo (`bun run lint`, `bun run format`). `lint` no longer runs `tsc`; use `check:strict`.
- **react**: `initialState` may change until the component mounts (e.g. a browser-only value available right after hydration): the screen follows it, and it names the saved state. Before, the first render's value was used for both.
- **vue**: `provideLiveConnection` connects in `onMounted`. During SSR it opened (and leaked) one connection per render.

### Fixed

- **core/build**: `liveStripPlugin` sent an empty `defaultState` and no actions to the browser when the state type was written inline (`LiveComponent<{ count: number }>`), and got lost with braces inside strings, comments and type annotations. `serverDir` works. A `defaultState` that uses an imported constant now stops the build with the file and the reason, instead of breaking in the browser.
- **client**: a server restart no longer moves the page from SSE (or WebSocket) to HTTP until reload. A transport that already worked gets about a minute of retries before the next one is tried, and is tried first again on the following reconnection.
- **core/client**: after a network drop the server had not noticed, the old connection stayed in the rooms and the person was counted twice (or was refused by `maxMembers`). The client now names its previous connection when it comes back and the server closes it at once. A connection whose heartbeat stops for about 2 minutes is closed too.
- **client**: a WebSocket stuck closing without a `close` event (network gone) kept `connected: true` indefinitely; the next heartbeat now replaces it.
- **core**: with a cluster adapter, two simultaneous first mounts of a singleton on the same server left the second client without a working instance.
- **client**: `useLive` uses `wss://` on HTTPS pages.
- **core**: `componentsPath` accepts a relative path and works with Node.js on Windows; a component file that fails to load is reported instead of silently skipped.
- **elysia / express / fastify**: `/live-client.js` answered 404 on Bun. **express / fastify**: the helpers accept `sse` and `http`.
- **rooms**: simultaneous joins and leaves no longer leave ghost members, exceed `maxMembers` or run hooks twice; whoever arrives during `onDestroy` waits and gets a new room; a hook stuck for 30 s is abandoned with a warning.
- **rooms**: `$rooms` and `$room.joined` follow the server. The client is told about joins and leaves made by server code (`ROOM_JOINED`, `ROOM_LEFT`) and returns to its rooms after a reconnection. Listeners stop after leaving and are not duplicated on return.
- **rooms**: an event of one room could reach another with a similar id (`chat:1` and `chat`), and `clearRoom('chat')` cleared `chat:vip`.
- **core**: a component unmounted while a join is being authorized does not become a member.
- **react**: changing the `room` prop moves to the new room; closing a screen while it mounts no longer leaves the component on the server; a connection lost or a timeout during mount no longer leaves the component stuck after reconnecting.
- **core**: `sendBinaryDelta` on a singleton reached only the first connection. It now behaves like `setState` there.
- **client**: a login made with `authenticate()` is repeated after a reconnection.
- **react**: values typed through `$field`, `$set` or assignment before the component mounted were lost, and the text disappeared from the field. They are now kept and sent on mount.
- **react**: a pending field sync was cancelled when the component connected or mounted right after typing.
- **core**: Node bridge (Express/Fastify) now honours `res.write()` backpressure, and HTTP transport bodies are read with a size cap before buffering — an endless chunked POST could grow memory without bound.
- **core**: assigning a whole object through the state proxy (`this.state.tags = {...}`) now emits a deep diff; removed keys used to survive on clients.
- **core**: leaving a room twice, or leaving without being a member, no longer runs `onLeave` (wrong online counts); joining cancels the pending destruction of an empty room.
- **client**: binary room frames that arrive before the component registers are kept and delivered, instead of lost.
- **react**: `await $sync()` resolved before sending the fields (default sync mode), so a submit right after it could miss the last edit. It now sends pending fields immediately and waits for the server.
- **react**: messages kept during mount were discarded, so after a reload the screen showed the initial state while the server had the restored one.
- **client**: in-flight requests are rejected as soon as the transport closes instead of waiting for the timeout.
- **vue / plugin-kit / cli**: 15 bugs found by new tests, incl. the CLI inspector never recognising mounts.
- **react**: provider default `maxReconnectAttempts` was 5, contradicting the documented infinite reconnection. Now defaults to infinite.
- **core**: lifecycle-hook and cluster-persistence errors in `ComponentRegistry` are logged instead of silently swallowed.
- **core**: a key removed below `deepDiffDepth` (default 3) never disappeared, on the server or on clients. The delta now marks it, for component and room state.
- **core**: singletons — using one twice on the same connection counts both uses, so unmounting one keeps the other, and `onClientJoin`/`onClientLeave` run once per connection; `onClientLeave` also runs when the connection drops; the `ERROR` event of a failed action goes only to its caller; a connection leaving no longer takes the singleton out of its rooms.
- **core / client**: a connection that died without a close event stayed "connected" forever. The server now answers `PING` with `PONG`, and the client reconnects after 3 heartbeats in a row with nothing received (or that could not be sent). Servers that never sent a `PONG` on the connection (0.10) are not held to it, and 0.10 clients ignore the `PONG`. The first `PING` goes out as soon as the connection opens.
- **client**: `disconnect()` and `reconnect()` reject in-flight requests with `CONNECTION_LOST` instead of leaving them to time out.
- **client**: several `registerComponent` / `registerBinaryHandler` calls for the same id all receive messages (a singleton used twice on a page). The last one used to replace the others, and removing one silenced all.
- **client**: `LiveComponentHandle` / `useLive` came back dead after a reconnection (`mounted` stayed `true` and every call failed with `COMPONENT_REHYDRATION_REQUIRED`). It now resumes from the last signed state, or mounts from scratch if the server refuses it, also with `autoMount: false` if it had been mounted. While disconnected `mounted` is `false`, `componentId` is `null` and `call()` fails with `NOT_MOUNTED`. After an explicit `unmount()` it stays unmounted. Its binary decoder follows the new id.
- **client / react / vue**: a singleton resumed after a reconnection takes the current shared state from the response, also when used twice on the page.
- **elysia**: `allowedOrigins` refused every WebSocket, the allowed origins included (code 4003), because the origin was never read from the upgrade request.
- **elysia**: `maxPayloadLength` had no effect. Bun has a single limit per server, so it now applies to every `.ws()` route of the app; a limit already set in `new Elysia({ websocket })` is kept unless the option is given. Frames above it close the connection. With the default (4MB), raising `maxMessageSize` also requires raising `maxPayloadLength`.
- **core / client**: `adaptiveChunking: true` failed as soon as a chunk grew past the declared size (`Chunk too large`). The client now declares `maxChunkSize` in `FILE_UPLOAD_START` (up to 1MB) and the server accepts chunks up to it. Adaptive uploads from 0.10 clients do not declare it and are still refused.
- **client / react / vue**: a logged-in user lost the component state on reconnection, because it was resumed before the login of the new connection was answered. Resuming now waits for that answer, for at most 5 seconds; if the login is refused or never answers, the component mounts from scratch. A resume refused with `AUTH_DENIED`, or interrupted by another drop, no longer discards the saved state, and in React it is resumed after a new login.
- **client / react**: the second use of a singleton on a page missed the changes that arrived between its mount response and its `registerComponent`, because the first use was already registered for the same id. They are now kept for it.
- Tests: Redis test files no longer share a database (parallel `flushdb` wiped each other); cluster tests wait on conditions instead of fixed sleeps; perf benchmarks get 30s timeouts.

## [0.9.0] - 2026-04-16

Handler decoupling (issue #28), binary state codec, and React provider async-import fix. All packages bumped to 0.9.0.

### Fixed

- **react**: handlers registered synchronously in child `useEffect` during the first render were silently dropped because `LiveConnection` is created via async dynamic `import()` inside the provider's own `useEffect`. Before the import resolved, `registerRoomBinaryHandler` (and peers) returned an `() => {}` stub. Binary `ROOM_EVENT` frames arriving after that were routed to an empty handler set, so room `on('event', …)` callbacks never fired. The provider now queues handlers registered pre-connection and drains them after `LiveConnection` is constructed; the returned unsub works in both the queued and post-drain states.
- **client**: `RoomHandle` lookup is now decoupled from the manager's lifecycle (issue #28), so `destroy()` + re-join cycles (React Strict Mode, route remounts) no longer leak stale handler references.

### Changed — Breaking

- **core**: `timestamp` field removed from outgoing `STATE_DELTA`, `STATE_UPDATE`, `BROADCAST`, and `ERROR` message payloads. Clients that read `msg.timestamp` will see `undefined`. Read timestamps from wrapping transports or re-add explicitly if needed.

### Added

- **Binary state codec** — new `BinaryStateCodec` in both core and client packages for zero-copy, zero-GC, fixed-layout binary encoding of state deltas (auto-generated from a component's `defaultState`).
- **React Strict Mode test suite** — `rooms.react-strict-mode.test.ts` covers the destroy/rejoin cycles that broke in issue #27/#28.

## [0.8.0] - 2026-04-14

Performance and ID generation overhaul. Core, client, react, vue, and redis packages bumped.

### Added

- **Custom ID generator** — `LiveServerOptions.generateId` allows devs to provide their own `() => string` function
- **Compact default IDs** — 8-char IDs (64-char alphabet, ~48 bits entropy) replace UUIDs and timestamp-based IDs across all packages
  - ~5x faster than `crypto.randomUUID()`, 78% smaller on the wire
  - Buffered `crypto.getRandomValues` with pre-computed char code lookup table
- **`generateId()` exported** from both `@fluxstack/live` (server) and `@fluxstack/live-client` (browser)
- **Performance test suites** for ID generation, handleMessage flow, sanitizePayload, and WebSocket optimizations

### Changed — Performance

- **`sanitizePayload` zero-copy** — clean payloads (99% of cases) pass through without object cloning. Only allocates when dangerous keys (`__proto__`, `constructor`, `prototype`) are found. ~1.7x faster.
- **JSON depth check removed** — `JSON.parse` already validates nesting; the character-by-character pre-scan was redundant overhead
- **Dead fields removed from ACTION_RESPONSE** — `originalType`, `responseId`, `timestamp` were never read by clients. Response is 34% smaller (164 → 109 bytes).
- **`timestamp` removed from client requests** — server never read it
- **Duplicate `updateComponentActivity` eliminated** — was called twice per CALL_ACTION
- **`findRemoteSingleton` skipped when no cluster** — avoids unnecessary Map lookup
- **`Date.now()` dead code removed** from `ActionSecurityManager`
- **`lastActivity` changed from `Date` to `number`** — avoids object allocation per message
- **`getSerializableState()` call deduplication** — 7 redundant calls eliminated across mount, rehydrate, and cluster paths
- **Heartbeat: 1 ping per connection** instead of N pings (1 per component). 98% less overhead for apps with many components.
- **TextDecoder singleton** in client — reused instead of `new TextDecoder()` per binary message. ~2.5x faster.
- **Broadcast pre-serialization** — `broadcastToRoom` serializes once with `JSON.stringify`, sends pre-serialized string to all connections via `queuePreSerialized`
- **Reconnect with exponential backoff** — 1s, 2s, 4s, 8s, 16s cap instead of fixed 1s interval

### Fixed

- **Browser `crypto.createHmac` error** — client/react/vue now import `generateId` from `@fluxstack/live-client` instead of `@fluxstack/live` core (which pulls in Node-only `StateSignature`)

## [0.7.1] - 2026-04-11

Three follow-up bug fixes that surfaced after 0.7.0. No API breaks — a
pure patch release.

### Fixed

- **`$room(X, id).emit(event, data)` silently dropped events on the
  caller's own `room.on` handlers** (#15). The proxy emit hardcoded
  `excludeComponentId = self.componentId`, while `this.emit(...)` from
  inside a `LiveRoom` subclass passed no exclusion — an undocumented
  asymmetry that surprised users expecting `emit` to mean "deliver to
  every subscriber". Fix adds a third `options` argument:
  `emit(event, data, { includeSelf: true })`. Default stays exclude-self
  for backward compatibility; explicit opt-in restores
  deliver-to-everyone semantics. `ComponentRoomProxy.ts`.
- **`setState({ x: room.state.x })` could silently skip the next delta**
  (#13). `computeDeepDiff` uses `oldVal === newVal` as a fast-path,
  which is only sound if the framework owns the previous state
  exclusively. When a component mirrored a room ref via `setState`, the
  component's `_state` ended up aliased with a ref the room also held;
  when the room later mutated that ref in-place via `deepAssign`, the
  component's "previous" state was updated too, and the next diff
  short-circuited — no `STATE_DELTA` emitted, client never saw the
  change. Fix moves ownership to the assignment boundary:
  `deepAssignImpl` now `structuredClone`s a plain object when there is
  no plain-object counterpart in the target, so refs cannot leak into
  `_state`. `utils/deepDiff.ts`.
- **Binary protocol fail-loud pass** (#7). Ten latent bugs in the
  binary/JSON transport surface, all flagged by a preventive bug-hunt
  suite. Common pattern: silent data loss from `u8` length prefixes
  wrapping without validation, empty `catch` blocks, silent fallbacks
  in the msgpack encoder/decoder, and missing telemetry for drop paths.
  Framework now rejects `componentId > 255 bytes` loudly instead of
  corrupting wire frames, fails the codec strictly on decode errors
  instead of returning a partial result, and emits telemetry on every
  drop path. `ComponentStateManager.ts`, `protocol/*`.

## [0.7.0] - 2026-04-10

Six issues closed (#2–#7) across security, lifecycle, state semantics,
and the binary/JSON transport surface. The common theme is **failing
loudly instead of silently dropping data**: the framework now surfaces
classes of bugs that previously produced silent server↔client drift.

### Security

- **Replay attack across nonce eviction is closed** (#4). The nonce map
  cap (added in 0.6.1 to prevent DoS) used to evict legitimate nonces
  that were still within their TTL, opening a replay window for an
  attacker holding a captured `SignedState`. The manager now tracks an
  `evictionHighWaterMark` set to the newest embedded timestamp ever
  evicted, and `validateNonce` rejects any nonce whose embedded ts is at
  or below that mark. Fail-closed. `StateSignature.ts`.
- **`$auth.session` is now deep-frozen** (#4). `AuthenticatedContext`
  used to store the caller's session by reference, so a handler bug
  that mutated `this.$auth.session.roles.push('admin')` silently
  altered every subsequent `authorize()` decision in the same process.
  The constructor now copies `roles`/`permissions`, freezes them,
  freezes the session, and freezes the context instance itself.
  `ANONYMOUS_CONTEXT` (a shared singleton) is also frozen.
  `LiveAuthContext.ts`.
- **`authorize()` return value is strictly coerced** (#4). A
  user-supplied `authorize()` that returned a primitive (`'true'`, `0`,
  `null`, `undefined`, or an object without `allowed`) used to land in
  `result.allowed === undefined`. Callers using `if (!result.allowed)`
  were fail-closed by accident, but strict consumers checking
  `result.allowed === false` would miss the deny. New
  `coerceAuthResult` helper accepts only `true`, `false`, or objects
  with explicit `allowed: true/false`. `LiveAuthManager.ts`.

### Added

- **`getBatcherStats()` / `resetBatcherStats()`** exported from
  `@fluxstack/live` (#7). Running totals of messages dropped by the
  `WsSendBatcher` across three drop paths:
  - `droppedBackpressure` — per-connection queue reached
    `MAX_QUEUE_SIZE`.
  - `droppedClosed` — WebSocket was closed at queue or flush time.
  - `droppedSerializationError` — `JSON.stringify` / `ws.send` threw
    during flush.
- **One-shot backpressure warning** per connection (#7). When the
  batcher starts dropping for a given ws, a single `liveWarn` is
  emitted (gated by a `WeakSet`) so operators notice churn without log
  spam.
- **Regression suites** totalling 92 new tests across the fixes:
  - `StateSignature.replay-eviction.test.ts` (5)
  - `auth/session-freeze.test.ts` (8)
  - `auth/authorize-strict-return.test.ts` (13)
  - `rooms/LiveRoomManager.lifecycle-hooks.test.ts` (14, 1 skipped)
  - `component/setstate-edge-cases.test.ts` (15)
  - `transport/protocol-codec.test.ts` (28)
  - `utils/deepDiff.test.ts` (+8)

### Changed — Breaking

- **`setState({ x: null })` at the top level now stores `null`** instead
  of deleting the key (#6). Top-level state keys come from the
  component's `defaultState` schema and are not dynamically added or
  removed. Any `Nullable<T>` field is now expressible; any code that
  was (accidentally) using null-at-root to delete a key needs to
  restructure. Nested `null` inside a `Record<string, T>` still works
  as a deletion sentinel — this is what the issue #1/#3 fix needed and
  what game rooms rely on. Applied consistently in all five
  server/client deep-merge implementations. `deepDiff.ts`,
  `react/useLiveComponent.ts`, `vue/index.ts`, `client/component.ts`,
  `client/rooms.ts`.
- **`setState({ x: undefined })` is now a no-op** (#6). `undefined`
  values used to leak into internal state and then be stripped by
  `JSON.stringify` on the wire, silently desyncing server and client.
  Both `computeDeepDiff` and `deepAssign` now skip `undefined` values
  entirely. Callers wanting to clear a field should pass `null` if the
  type allows it.
- **`LiveComponent.$options.deepDiff` default flipped to `true`** (#3).
  Aligns with `LiveRoomManager` which already defaulted to `true`. In
  the old shallow default, `setState({ players: {...next} })` emitted
  `{ players: { A: ... } }` without marking removed keys as `null`, so
  the client's deepMerge never deleted them. Opt out with
  `static $options = { deepDiff: false }`.
- **`onCreate` now runs BEFORE the first `onJoin`** on a `LiveRoom`
  (#5). The previous order contradicted the `LiveRoom.ts:148` docs
  ("Called once when the room is first created (first member joins)")
  — the first member saw uninitialized state. Any room that relied on
  the buggy order should move its first-member initialization into
  `onCreate`.
- **`onJoin` throwing is now treated as an implicit rejection** (#5).
  Previously a sync throw propagated out of `joinRoom` and crashed the
  transport; an async rejection became `unhandledRejection`. Both now
  take the same path as `return false` and reject the join cleanly.
- **`onDestroy` is now awaited** so `Promise<false>` can cancel
  destruction (#5). The documented `async onDestroy() { return false }`
  cancel signal was silently ignored because the code compared a
  Promise to `false`. The empty-room cleanup is extracted into a
  private `scheduleEmptyRoomDestruction` helper that awaits the result,
  honours `Promise<false>`, and isolates throws.
- **`onEvent` is observer-only** (#5). `emitToRoom` is synchronous and
  the broadcast cannot be cancelled or mutated by a hook return value.
  The hook can still be declared `async` but its completion is not
  awaited before the broadcast. Sync throws and async rejections are
  now caught and logged instead of crashing / surfacing as
  `unhandledRejection`.
- **`msgpackEncode` now throws on unsupported types** instead of
  silently emitting nil or empty maps (#7). Previously `Date` became
  `{}` (because `Object.keys(new Date())` is `[]`), and `BigInt`,
  `Symbol`, `Function`, `Map`, `Set`, `RegExp` all fell through to the
  `0xc0` (nil) fallback — silent data loss. Each type now throws
  `TypeError` with a clear message pointing at the supported
  alternative (store timestamps as numbers, convert `Map` to a plain
  object, etc.).
- **Binary frame field limits are enforced** (#7). `sendBinaryDelta`,
  `buildRoomFrame`, `buildRoomFrameTail`, and `prependMemberHeader`
  now `throw` when `componentId` or `roomId` exceeds the u8 length
  prefix (255 bytes), or when `event` exceeds u16 (65535 bytes).
  Framework-generated ids are ~41 bytes so normal use is unaffected;
  custom id schemes that were silently wrapping are now caught.
- **`msgpackDecode` rejects truncated input** (#7). Previously
  `decodeAt` returned `{ value: null, offset }` on buffer underrun and
  kept decoding, so a truncated frame produced a corrupt object where
  truncated fields were indistinguishable from real nulls. Every read
  site now asserts `needBytes` and throws `RangeError`. Unknown type
  bytes throw `TypeError` instead of silently returning `null`.
- **`sendBinaryImmediate` / `sendImmediate` now flush the per-WS batch
  queue first** (#7). Previously
  `queueWsMessage(A); sendBinaryImmediate(B)` sent `B` before `A`
  because batched messages waited for the next microtask while binary
  writes were synchronous. A binary state delta could therefore
  overtake the JSON `STATE_UPDATE` that established its keys. Both
  immediate senders now call a new `flushOne()` helper on the same ws
  before writing, preserving caller ordering.

### Fixed

- **`@fluxstack/live-react` `useEffect` re-registered the component on
  every `STATE_DELTA`** (#2). The register effect had `stateData` and
  the caller's handler props (`onStateChange`, `onRehydrate`,
  `onError`) in its dependency array, causing an unregister → register
  cycle per delta — unnecessary overhead and a risk of message loss in
  the gap. Deps reduced to
  `[componentId, registerComponent, registerBinaryHandler, updateState]`;
  handlers, persist metadata, and the binary decoder are now read via
  refs (`handlersRef`, `persistMetaRef`, `binaryDecoderRef`).
  `useLiveComponent.ts`.
- **Key removal not detected in nested `Record<string, T>`** (#3). See
  the `deepDiff` default change above.
- **`cleanupComponent` could leak members on `onLeave` throw** (#5).
  The for-of loop wrapped `await instance.onLeave(...)` without a
  try/catch, so a single bad hook stopped the loop and left the
  component as a member of every subsequent room. Each iteration is
  now wrapped individually; the single-room `leaveRoom()` path got the
  same protection.
- **`WsSendBatcher` swallowed serialization errors** (#7). The `catch`
  block inside `flushAll` was empty, so circular refs, `BigInt`,
  getter throws, and post-close `ws.send` failures were all silenced
  with no telemetry. Now each failure increments
  `droppedSerializationError` and emits `liveWarn`. This is also what
  turns a circular state into a visible error instead of a stack
  overflow.

### Not fixed — documented limitations

Captured as pinned tests in the new regression suites so any future
change is an explicit decision:

- **Shallow state proxy** — `this.state.nested.x = y` emits no delta.
  Users should call
  `setState({ nested: { ...this.state.nested, x } })`.
- **`Map` / `Set` as state values** serialize as `{}` on the wire.
  State must remain JSON-serializable; the msgpack path now `throws`
  (see breaking changes above), but the JSON path still silently
  serializes them as empty.
- **`Date` is reference-compared** by `computeDeepDiff`; two equivalent
  Date instances emit a delta. Store timestamps as numbers.
- **`ComponentMessaging.emit()` accepts any string as `type`** — the
  `LiveMessage['type']` union is TypeScript-only. No runtime whitelist.
- **`onStateChange` reentrancy guard** — cascading `setState` inside
  `onStateChange` applies the change and emits a delta, but the hook
  itself is not re-entered. Intentional.

## [0.6.1] - 2026-04-10

- `fix: add null-deletion to React/Vue deepMerge, add benchmarks` (3c5f7b3)
- `fix: detect and apply key removals in deepDiff/deepAssign (fixes #1)` (b5a96bf)
- `fix: nonce Map capped at 100k entries to prevent DoS` (18424af)

## [0.6.0] - earlier

- Initial public baseline with async lifecycle, security fixes, and
  stability improvements. See commit `ce2844d`.
