# @fluxstack/live/react

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/live-react`, only repeats `@fluxstack/live/react` and gets no more versions.

**Your server class, as a React hook.**

`Live.use(Counter)` mounts a [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) component and gives you its state and its actions. When the state changes on the server, the component renders again.

## Install

```bash
bun add @fluxstack/live react
```

React 18 or newer. On the server you need one of the [adapters](https://github.com/FluxStackCore/fluxstack-live#packages).

## Start

```tsx
import { LiveComponentsProvider, useLiveComponent } from '@fluxstack/live/react'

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

By name, it works with any server, but the actions are not typed. If server and client share a repository, there is something better.

## Typed from the server class

```ts
// app/server/live/Counter.ts
import { LiveComponent } from '@fluxstack/live'

export class Counter extends LiveComponent<typeof Counter.defaultState> {
  static componentName = 'Counter'
  static defaultState = { count: 0 }
  static updatableFields = [] as const // the browser cannot write the state directly
  static publicActions = ['increment'] as const // it can only call this

  increment() {
    this.state.count++
  }
}
```

```tsx
// app/client/src/Counter.tsx
import { Live } from '@fluxstack/live/react'
import { Counter } from '@server/live/Counter'

export function CounterButton() {
  const counter = Live.use(Counter)

  return (
    <button disabled={!counter.$ready} onClick={() => counter.increment()}>
      {counter.$state.count}
    </button>
  )
}
```

Import the class itself, not `import type`. A Vite plugin replaces it in the browser with its name, initial state and list of actions, so the server code never ships:

```ts
// vite.config.ts
import { liveStripPlugin } from '@fluxstack/live/build'
import { defineConfig } from 'vite'

export default defineConfig({
  root: 'app/client',
  plugins: [liveStripPlugin()],
})
```

The plugin follows this layout: components in `app/server/live/`, imported as `@server/live/...` by files inside a `client/` folder. In another folder, say which, from the folder of `vite.config.ts`: `liveStripPlugin({ serverDir: 'server/live' })`. A component outside it stops the build, so its code never ships by mistake. Map `@server/*` to `./app/server/*` in the `paths` of your `tsconfig.json`. In a [FluxStack](https://github.com/FluxStackCore/FluxStack) project all of this is ready.

> The plugin copies `defaultState` as text, so write its values inline: an imported constant or a function call stops the build with the name of the file.

With Vite on a port of its own, send the API to your server. Without this the screen stays connecting:

```ts
server: { proxy: { '/api': { target: 'http://localhost:3000', ws: true } } }
```

### Without the plugin (Next, for example)

Import only the type and call the component by name. No server code is involved, so there is nothing to remove:

```tsx
'use client'
import type { ClientActions } from '@fluxstack/live'
import { useLiveComponent } from '@fluxstack/live/react'
import type { Counter } from '../server/live/Counter'

export function CounterButton() {
  const counter = useLiveComponent<typeof Counter.defaultState, ClientActions<typeof Counter>>('Counter', { count: 0 })
  return (
    <button disabled={!counter.$ready} onClick={() => counter.increment()}>
      {counter.$state.count}
    </button>
  )
}
```

In Next, run the live server next to it with a custom server, and use `transport="sse"`.

Actions arrive typed as the client sees them, always `async` and with one payload:

| On the server                                     | On the client                                    |
| ------------------------------------------------- | ------------------------------------------------ |
| `increment() { this.state.count++ }`              | `() => Promise<void>`                            |
| `total(p: { from: number }): number`              | `(payload: { from: number }) => Promise<number>` |
| `remove(p: { id: string }, caller: ActionCaller)` | `(payload: { id: string }) => Promise<void>`     |

Keep `as const` on `publicActions`: without it TypeScript forgets the names and suggests every method of the class. The server still refuses the ones not listed.

## Wait for `$ready`

`$connected` only says that the line is open. The server still has to create the component, and an action called in between fails. `$ready` covers both, so use it to enable buttons and to start effects:

```tsx
import { useEffect } from 'react'
import { useLiveComponent } from '@fluxstack/live/react'

export function Presence() {
  const presence = useLiveComponent('Presence', { online: 0 })

  useEffect(() => {
    if (!presence.$ready) return // not $connected
    void presence.$call('hello')
  }, [presence.$ready])

  return <span>{presence.$state.online} online</span>
}
```

`<Live.Boundary live={presence} loading={...} error={...} offline={...}>` does the same for a piece of screen: the children appear only when the component is ready. `<Live.Status live={presence} />` is a small connection badge. Their default look uses Tailwind classes.

| `$status`      | Meaning                                                                                                                                 |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `connecting`   | The connection is opening                                                                                                               |
| `disconnected` | The connection is down                                                                                                                  |
| `reconnecting` | Connected again, restoring the previous state                                                                                           |
| `loading`      | The mount request is on its way                                                                                                         |
| `mounting`     | Connected, waiting for the server to create the component                                                                               |
| `synced`       | Ready: `$ready` is `true`                                                                                                               |
| `error`        | The mount failed, or the server refused an action or a field. In the second case the component is still there and `$ready` stays `true` |

## Forms

`$field` binds an input to a field of the state:

```tsx
import { useLiveComponent } from '@fluxstack/live/react'

export function Profile() {
  const form = useLiveComponent('Profile', { name: '', email: '' })

  return (
    <form>
      <input {...form.$field('name', { syncOn: 'blur' })} />
      <input {...form.$field('email', { syncOn: 'change', debounce: 500 })} />
    </form>
  )
}
```

List in the component the fields the browser may write. Nothing else is needed:

```ts
static updatableFields = ['name', 'email'] as const
```

Text typed before the component mounts is kept and sent when it does. What is waiting for the debounce, or already left the field, is sent before any action you call, and when the component leaves the screen (closing the tab is not covered).

`await form.$sync()` sends everything right away, manual fields included. It rejects with a `LiveError` if the server refuses a value or if the component is not mounted, so keep it in the same `try` as the action:

```tsx
try {
  await form.$sync()
  await form.submit()
} catch (error) {
  setMessage(String(error))
}
```

A value that was on its way when the connection dropped stays on screen and is sent again after the reconnection. **The last write wins**, as with text typed offline: it replaces what someone else saved in the meantime. If that matters, keep a version in the state and refuse the old one in a `setValue` of your own, listed in `publicActions`.

Changing the `room` prop sends the pending text to the old room and starts the new one clean. Text typed while offline cannot be delivered to a room you already left, and is dropped.

## Who is in the room

For a room with `static presence`, `$room<DocRoom>('doc:1').presence` is the list of people, one entry each. The component renders again when the `presence`, the `state` or the `joined` of a room it reads changes.

```tsx
const people = doc.$room<DocRoom>('doc:1').presence
const typing = people.filter((person) => person.typing && !person.me)
```

## Errors

A failed action rejects with a `LiveError`. Decide by the code, not by the text:

```tsx
import { isLiveError, useLiveComponent } from '@fluxstack/live/react'

export function BuyButton() {
  const shop = useLiveComponent('Shop', { stock: 0 })

  async function buy() {
    try {
      await shop.$call('buy')
    } catch (error) {
      if (isLiveError(error, 'OUT_OF_STOCK')) alert('Sold out')
      else throw error
    }
  }

  return <button onClick={buy}>Buy ({shop.$state.stock} left)</button>
}
```

The last failure is also in `$error` (text) and `$errorCode`.

## The provider

It takes the options of [`LiveConnection`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/client#choosing-the-transport). With none, it opens a WebSocket on the current host and reconnects for as long as it takes.

```tsx
import type { ReactNode } from 'react'
import { LiveComponentsProvider } from '@fluxstack/live/react'

export function Realtime({ token, children }: { token: string; children: ReactNode }) {
  return (
    <LiveComponentsProvider transport={['sse', 'http']} auth={{ token }}>
      {children}
    </LiveComponentsProvider>
  )
}
```

`auth` follows the prop: a token that arrives later, changes or goes away (logout) switches the user of the open connection, without reconnecting. The other options are read once.

When credentials can be used only once (a signature with a nonce) or expire, pass a function, sync or async. It is called on every connection, so a reconnection logs in with fresh ones:

```tsx
<LiveComponentsProvider auth={async () => ({ token: await getFreshToken() })}>
```

A new function on each render does not log in again. Another Provider, with another function, has its own connection and its own login. `authenticate()` accepts a function too, and `authenticate({})` logs out. It can be called before the connection opens, in a `useEffect` for example: the promise resolves with the server's answer. Components mount after the login in progress (up to 5 seconds), so `onMount` sees the user.

`useLiveComponents()` gives the connection itself: `connected`, `sendMessage`, `reconnect` and others.

## Also here

- **Options of `Live.use`**: `room`, `userId`, `initialState`, `persistState`, `persistKey`, `onMount`, `onError`, `onStateChange`.
- **`$onBroadcast(handler)`** receives the events the class declares in its third generic, typed by `event.type`.
- **`$call`, `$callAndWait`, `$fire`** call an action by name. `$callAndWait` resolves with the whole response (the value is in `result`); like the others, it rejects when the server refuses.
- **`$mount()`, `$unmount()`**: manual control. After `$unmount()` the component stays unmounted, even after a reconnection, until `$mount()`, which starts from scratch.
- **Initial state**: `Live.use(Chat, { initialState: { username } })`. The server accepts only the fields in `updatableFields` or `mountFields` of the component; the others start from `defaultState`.
- **Uploads**: `useChunkedUpload(componentId, options)` sends a file in pieces and reports `progress`, `uploading` and `error`. `useLiveChunkedUpload(live, options)` connects it to an upload component on the server, which must declare `static upload = true` and have these five actions in `publicActions`: `startUpload`, `updateProgress`, `completeUpload`, `failUpload` and `reset`.
- **Server rendering**: `Live.use()` renders the initial state without connecting and hydrates without mismatches. That state ends up in the page's HTML, so never put protected data in `defaultState` or `initialState`.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Writing the server class](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/core#readme) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
