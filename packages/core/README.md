# @fluxstack/live

**State that lives on the server and shows up on every screen.**

You write a class. When one of its fields changes, the connected browsers receive the change. Its methods become functions they can call, and only the ones you list.

This is the core: it knows nothing about React or Express. Add one server adapter and one client.

| Server                                                                                                         | Client                                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [`@fluxstack/live-elysia`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/elysia#readme)   | [`@fluxstack/live-react`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/react#readme)   |
| [`@fluxstack/live-express`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/express#readme) | [`@fluxstack/live-vue`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/vue#readme)       |
| [`@fluxstack/live-fastify`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/fastify#readme) | [`@fluxstack/live-client`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/client#readme) |

## Install

```bash
bun add @fluxstack/live @fluxstack/live-elysia elysia
```

## A shared to-do list

```ts
import { Elysia } from 'elysia'
import { LiveComponent, LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live-elysia'

interface Todo {
  id: string
  text: string
  done: boolean
}

class TodoList extends LiveComponent<typeof TodoList.defaultState> {
  static componentName = 'TodoList'
  static singleton = true // one list for everybody; leave it out for one per visitor
  static defaultState = { todos: [] as Todo[] }
  static updatableFields = [] as const // the browser cannot write the state directly
  static publicActions = ['addTodo', 'toggleTodo'] as const // it can only call these

  addTodo(payload: { text: string }) {
    const text = String(payload.text).trim().slice(0, 200)
    if (!text) return
    this.state.todos = [...this.state.todos, { id: crypto.randomUUID(), text, done: false }]
  }

  toggleTodo(payload: { id: string }) {
    this.state.todos = this.state.todos.map((todo) => (todo.id === payload.id ? { ...todo, done: !todo.done } : todo))
  }
}

const app = new Elysia()
const server = new LiveServer({
  transport: new ElysiaTransport(app),
  components: [TodoList],
})

await server.start()
app.listen(3000)
```

**Reassign, don't mutate in depth.** The state notices `this.state.todos = [...]`, not `this.state.todos.push(...)`. If you prefer to mutate nested objects, turn on `static $options = { recursiveProxy: true }`.

## Three kinds of state

| Where           | The browser                                                                                |
| --------------- | ------------------------------------------------------------------------------------------ |
| `this.state`    | Reads it. Writes only the fields in `updatableFields`; none if you do not declare the list |
| `this.$private` | Never sees it                                                                              |
| `this.$auth`    | Sees who is logged in. Set by the server's auth provider, cannot be changed                |

The list is also valid for the initial state sent by the page (`Live.use(Chat, { initialState })`): the other fields start from `defaultState`. To accept a field only when mounting, use `static mountFields = ['username']`. `static updatableFields = '*'` opens every field of `defaultState`, as it was before 0.13.0. A refused write answers `PROPERTY_REJECTED` with the line to write in the class, and outside production the server lists, when it starts, the components that have state and neither list.

## Who may do what

```ts
import { z } from 'zod'
import { LiveComponent } from '@fluxstack/live'

export class AdminPanel extends LiveComponent<typeof AdminPanel.defaultState> {
  static componentName = 'AdminPanel'
  static defaultState = { banned: [] as string[] }
  static updatableFields = [] as const
  static publicActions = ['ban'] as const

  static auth = { required: true, roles: ['moderator'] } // to open the component
  static actionAuth = { ban: { roles: ['admin'] } } // to call this action
  static actionSchemas = { ban: z.object({ userId: z.string().min(1) }) } // what it accepts
  static actionRateLimit = { maxCalls: 10, windowMs: 1000 }

  ban(payload: { userId: string }) {
    this.state.banned = [...this.state.banned, payload.userId]
  }
}
```

`actionAuth` also takes `authorize: (auth, payload) => boolean` for rules such as "only the owner". Any object with a `safeParse` method works as a schema: install the version of Zod you prefer, or use something else. Teach the server to recognize your users with `server.useAuth(provider)`, where the provider implements `LiveAuthProvider`.

When the user logs out or changes, `static auth` is checked again: the components that refuse the new user are unmounted, and the others get the new user in `this.$auth`.

## Uploads

Files are refused until a component declares that it takes them. Only whoever mounted the component can send, so `static auth` applies too.

```ts
export class Avatar extends LiveComponent<typeof Avatar.defaultState> {
  static componentName = 'Avatar'
  static updatableFields = [] as const
  static defaultState = { url: '' }
  static upload = { maxSize: 5 * 1024 * 1024, types: ['image/*'] } // or `true`
}

new LiveServer({ transport, fileUpload: { uploadsDir: './uploads', publicPath: '/files' } })
```

The server saves the file and answers with `${publicPath}/<name>` (default `/uploads`); serving that folder is up to your application. `fileUpload` also sets the limits: `maxUploadSize`, `allowedTypes`, `maxBytesPerUser`, `maxBytesPerIp` (for whoever is not logged in), `maxActiveUploads`, `maxActiveUploadsPerClient` and `maxActiveBytes`.

Behind a proxy all visitors have the proxy's address. For SSE and HTTP, read the right one with `sse: { getRemoteAddress: (request, socketAddress) => ... }`; over WebSocket, raise `maxBytesPerIp` and `maxActiveUploadsPerClient`.

## Lifecycle

| Hook                                        | When                                          |
| ------------------------------------------- | --------------------------------------------- |
| `onConnect()`                               | The connection is established                 |
| `onMount()`                                 | The component is ready; may be `async`        |
| `onRehydrate(previousState)`                | The state came back after a reconnection      |
| `onStateChange(changes)`                    | After a state change                          |
| `onAction(action, payload)`                 | Before an action; return `false` to cancel it |
| `onRoomJoin(roomId)`, `onRoomLeave(roomId)` | Entering and leaving a room                   |
| `onAuthChange()`                            | The connection logged in or out               |
| `onDisconnect()`                            | The connection was lost                       |
| `onDestroy()`                               | Before cleanup; synchronous                   |

All of them are `protected`. A singleton is destroyed when its last client leaves: save what must survive. In a cluster, when the server that has it stops, another one creates it again with the last state, and `onMount()` runs there.

## Errors with a code

```ts
import { LiveComponent, LiveError } from '@fluxstack/live'

export class Shop extends LiveComponent<typeof Shop.defaultState> {
  static componentName = 'Shop'
  static defaultState = { stock: 3 }
  static updatableFields = [] as const
  static publicActions = ['buy'] as const

  buy() {
    if (this.state.stock === 0) throw new LiveError('OUT_OF_STOCK', 'Sold out')
    this.state.stock--
  }
}
```

The client decides by the code, not by the text. A plain `Error` arrives as `ACTION_FAILED`; the framework's own codes (`AUTH_DENIED`, `RATE_LIMITED`, `INVALID_PAYLOAD`, `COMPONENT_NOT_FOUND`...) are in the `LiveErrorCode` type.

## Talking to other components

**Broadcasts** reach the components mounted with the same `room` option. Declare the events in the third generic and both sides are checked, here and in `$onBroadcast` on React:

```ts
import { LiveComponent } from '@fluxstack/live'

interface ChatEvents {
  message: { text: string }
}

export class Chat extends LiveComponent<typeof Chat.defaultState, {}, ChatEvents> {
  static componentName = 'Chat'
  static defaultState = { sent: 0 }
  static updatableFields = [] as const
  static publicActions = ['send'] as const

  send(payload: { text: string }) {
    this.state.sent++
    this.broadcast('message', { text: String(payload.text).slice(0, 500) })
  }
}
```

**Rooms** (`LiveRoom`) have their own state, private data, member limit and typed events. There is a full example in the [repository README](https://github.com/FluxStackCore/fluxstack-live#what-a-component-can-be). Browsers can only emit the events listed in `clientEvents`, in the room's `$options`.

### Who is in the room

```ts
export class DocRoom extends LiveRoom<{ text: string }, {}, {}, { name: string; typing: boolean }> {
  static roomName = 'doc'
  static defaultState = { text: '' }
  static presence = true
}

// in a component, after joining
this.$room(DocRoom, id).presence.set({ name: 'Ana' })
this.$room(DocRoom, id).presence.list // [{ id, tabs: 2, me: true, name: 'Ana' }]
```

One entry per person, however many tabs they have open. In the browser it is `$room<DocRoom>('doc:1').presence` in React, and `room<DocRoom>('doc:1').presence` in Vue and in the plain client. A lost connection stays in the list for 5 seconds; change it with `static presence = { graceMs: 10_000 }`.

Every member receives the whole list, with the ids of the logged-in users. Keep it small: up to 2 KB per person. After a login or logout the entry starts empty: write the name again in `onAuthChange()`.

## `LiveServer` options

| Option                                      | Default        | Purpose                                                                                                          |
| ------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `transport`                                 | required       | The adapter of your HTTP server                                                                                  |
| `components`                                | `[]`           | Component classes                                                                                                |
| `componentsPath`                            |                | Folder to scan for components in development                                                                     |
| `rooms`                                     | `[]`           | `LiveRoom` classes                                                                                               |
| `wsPath`                                    | `/api/live/ws` | WebSocket address                                                                                                |
| `sse`, `http`                               | `false`        | Turn on [SSE and long-polling](https://github.com/FluxStackCore/fluxstack-live/blob/main/specs/07-transports.md) |
| `httpPrefix`                                | `/api/live`    | Prefix of the monitoring and room routes; `false` removes them                                                   |
| `authorizeHttp`                             |                | `(req) => boolean` that opens those routes. Without it they answer 403                                           |
| `allowedOrigins`                            |                | Sites allowed to connect                                                                                         |
| `rateLimitMaxTokens`, `rateLimitRefillRate` | `100`, `10`    | Messages per connection: burst, and refill per second                                                            |
| `cluster`, `roomPubSub`                     |                | [Redis adapters](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/redis#readme) (experimental) |
| `relayRoomEvents`                           | `false`        | Room events also reach the members on other servers. Needs `roomPubSub`                                          |
| `shareRoomState`                            | `false`        | Room state, `meta` and member count are the same on all servers. Needs `roomPubSub`                              |
| `stateSignature`                            |                | The signed copy of the state: `secret`, `renewInterval`, [`renewAsPatch`](#large-states-that-change-often)       |
| `debug`                                     | `false`        | Logs                                                                                                             |

### Large states that change often

The browser keeps a signed copy of the state of each component, to continue after a lost connection or a reload. It is renewed at most once per second while the state changes, and each renewal carries the whole state: with a list of 1,000 items and one edit per second, 1,650 KB per minute, against 10 KB of changes.

```ts
new LiveServer({ transport, components, stateSignature: { renewAsPatch: true } })
```

With this option a renewal carries only what changed: 280 KB in the first minute, then about 42 KB per minute. Resuming works as before, also on another server with the same `secret`.

**What it costs.** The copy is kept uncompressed, in `localStorage` and in the message that resumes the component: about 4 times larger for that list (28 KB to 104 KB), and more for text that repeats itself. If it does not fit, or would take the `localStorage` of your site over 1 million characters, the component goes back to the compressed copy by itself. The server keeps digests of the last copy, about a tenth of its size and at most 128 KB per user (per connection without login), and drops them after a minute without changes.

It makes no difference for states up to 1 KB, for states that change almost whole each time, with `encryptionEnabled`, and for copies over 512 KB or over half of `maxMessageSize`. Clients older than the option keep receiving the whole copy, and so does everyone on a singleton while one of them is connected to it.

### Finding components by folder

`componentsPath` imports the components in a folder and writes an `auto-generated-components.ts` with their list. A relative path starts at the folder the server was started from. A bundler cannot follow imports made at run time, so for production pass that list too:

```ts
import { join } from 'node:path'
import { Elysia } from 'elysia'
import { LiveServer } from '@fluxstack/live'
import { ElysiaTransport } from '@fluxstack/live-elysia'
import { liveComponentClasses } from './live/auto-generated-components' // written by the first start()

const server = new LiveServer({
  transport: new ElysiaTransport(new Elysia()),
  componentsPath: join(import.meta.dirname, 'live'), // development
  components: liveComponentClasses, // production bundle
})
```

On the first run the file does not exist yet: start once without the import. The list has only the `.ts` files.

In your own build pipeline, `generateLiveComponentsFile({ componentsDir, outFile, importPrefix })` from `@fluxstack/live/build` writes the same file. That subpath also has `liveStripPlugin()`, the Vite plugin that [keeps server code out of the browser](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/react#typed-from-the-server-class).

## Also in the box

State signed with HMAC-SHA256 and protected against replay, payload sanitizing against prototype pollution, message size limits, chunked uploads, binary deltas for high-frequency updates and per-component metrics.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md) · [FluxStack, the full-stack framework built on it](https://github.com/FluxStackCore/FluxStack)

MIT
