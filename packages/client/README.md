# @fluxstack/live/client

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/live-client`, only repeats `@fluxstack/live/client` and gets no more versions.

**The browser side of [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live), without a UI framework.**

Mount a server component from any page, listen to its state and call its actions. Reconnection, authentication, rooms and uploads are included. Svelte, a `<script>` tag or a Node.js bot: if it runs JavaScript, it can take part.

Using React or Vue? [`live-react`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/react#readme) and [`live-vue`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/vue#readme) wrap this package.

## Install

```bash
bun add @fluxstack/live
```

## A counter

```ts
import { onConnectionChange, useLive } from '@fluxstack/live/client'

const button = document.querySelector('button')!
const counter = useLive('Counter', { count: 0 })

counter.on((state) => {
  button.textContent = String(state.count)
})
button.onclick = () => counter.call('increment')

onConnectionChange((connected) => {
  document.body.classList.toggle('offline', !connected)
})
```

`'Counter'` is the `componentName` of the class on the server.

The connection is shared by every `useLive` on the page. It goes to `/api/live/ws` on the current host (with `wss://` on HTTPS pages); the `url` option changes the address.

Other options: `room`, `userId`, `autoMount` (default `true`) and `debug`. `counter.destroy()` unmounts it.

### Without a bundler

`dist/live-client.browser.global.js` exposes everything in a `FluxstackLive` global:

```html
<script src="/live-client.js"></script>
<script>
  const counter = FluxstackLive.useLive('Counter', { count: 0 })
</script>
```

The `live()` and `expressLive()`/`fastifyLive()` helpers of the Express and Fastify adapters serve it at `/live-client.js`. Anywhere else, serve the file yourself: its import path is `@fluxstack/live/client/browser`.

## Choosing the transport

For anything beyond the defaults, create the connection:

```ts
import { LiveComponentHandle, LiveConnection } from '@fluxstack/live/client'

const connection = new LiveConnection({
  transport: ['sse', 'http'], // in order of preference; the server needs sse: true, http: true
  auth: { token: 'my-token' },
})

const counter = new LiveComponentHandle(connection, 'Counter', { initialState: { count: 0 } })
counter.onStateChange((state) => console.log(state.count))
```

It connects and mounts on its own. `counter.call()` works once `counter.mounted` is `true`.

| `LiveConnection` option    | Default       | Purpose                                                              |
| -------------------------- | ------------- | -------------------------------------------------------------------- |
| `transport`                | `'websocket'` | `'websocket'`, `'sse'`, `'http'`, `'auto'` (in that order) or a list |
| `url`, `sseUrl`, `httpUrl` | current host  | Addresses; here `wss://` is picked on HTTPS pages                    |
| `auth`                     |               | Credentials for the server's auth provider, or a function (below)    |
| `autoConnect`              | `true`        | Connect when created                                                 |
| `reconnectInterval`        | `1000`        | Base delay between attempts, in ms (doubles up to 16 s, randomized)  |
| `maxReconnectAttempts`     | `Infinity`    | Leave it alone unless you really want to give up                     |
| `heartbeatInterval`        | `30000`       | Ping interval, in ms                                                 |
| `debug`                    | `false`       | Logs                                                                 |

### Logging in

`auth` logs in on every connection, and `connection.authenticate(credentials)` on an open one; called without a connection, it waits for the next one and resolves with the server's answer. Components mount after the login in progress (up to 5 seconds), so `onMount` sees the user. `authenticate({})` logs out; reconnecting does not, because the last accepted credentials are sent again. When credentials can be used only once (a signature with a nonce) or expire, pass a function, sync or async. It is called on every connection, so a reconnection logs in with fresh ones:

```ts
import { LiveConnection } from '@fluxstack/live/client'

const connection = new LiveConnection({
  auth: async () => ({ token: await fetch('/api/live-token').then((r) => r.text()) }),
})
```

`connection.setAuth(auth)` replaces them now and for the next connections. A refused automatic login leaves the connection anonymous and warns in the console.

## Rooms

`handle.room('name:id')` is a room the component joined on the server: `state`, `on()`, `emit()` and, when the room has `static presence`, who is there.

```ts
const doc = handle.room<DocRoom>('doc:1')
doc.onPresence((people) => {
  list.textContent = people.map((person) => person.name).join(', ')
})
```

In a room without a `LiveRoom` class the browser may write: `await room.join()`, then `room.setState({ title })` or `room.title = 'x'`. The value shows at once. If someone else writes the same field at the same moment, everyone ends with the one the server processed last. A write the server refuses is undone, and the error goes to `onError`. Each field is replaced whole: `setState({ cfg: { a: 5 } })` drops the other keys of `cfg`.

## When an action fails

The promise rejects with a `LiveError`. Decide by the code:

```ts
import { isLiveError, useLive } from '@fluxstack/live/client'

const shop = useLive('Shop', { stock: 0 })

try {
  await shop.call('buy')
} catch (error) {
  if (isLiveError(error, 'OUT_OF_STOCK')) alert('Sold out')
  else throw error
}
```

## Building blocks

What the React and Vue packages are made of, for when you write your own bindings:

| Export                                                     | Purpose                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `getConnection(url?)`                                      | The connection shared by `useLive`                                                                            |
| `RoomManager`                                              | Rooms of a mounted component: `createHandle(roomId)` gives `join`, `leave`, `on` and `emit`                   |
| `ChunkedUploader`                                          | Sends a file in pieces, with progress: `new ChunkedUploader(componentId, { sendMessageAndWait, onProgress })` |
| `persistState`, `getPersistedState`, `clearPersistedState` | The signed state kept in `localStorage`, used to continue after a page reload                                 |
| `signatureReader`                                          | Reads the renewals of the signed state, also as patches (`stateSignature.renewAsPatch` on the server)         |

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Transports](https://github.com/FluxStackCore/fluxstack-live/blob/main/specs/07-transports.md) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
