# @fluxstack/live-react

React bindings for `@fluxstack/live-client`.

## Installation

```bash
bun add @fluxstack/live-react @fluxstack/live-client @fluxstack/live react zustand
```

## Quick Start

### 1. Provider

```tsx
import { LiveComponentsProvider } from '@fluxstack/live-react'

function App() {
  return (
    <LiveComponentsProvider url="ws://localhost:3000/api/live/ws" autoConnect={true} reconnectInterval={1000}>
      <MyComponents />
    </LiveComponentsProvider>
  )
}
```

### 2. Use Components

```tsx
import { Live } from '@fluxstack/live-react'
import { Counter } from '@server/live/Counter'

function CounterDemo() {
  const counter = Live.use(Counter)

  return (
    <div>
      <p>Count: {counter.$state.count}</p>
      <p>{counter.$connected ? 'Online' : 'Offline'}</p>
      <button onClick={() => counter.increment()}>+</button>
      <button onClick={() => counter.decrement()}>-</button>
    </div>
  )
}
```

> Import the component **class** (not `import type`). Add `liveStripPlugin()` from `@fluxstack/live/build` to your Vite config so the server code stays out of the browser bundle. It acts on `@server/live/*` imports made from files inside a `client/` folder.

### Typed actions

Only the methods listed in `publicActions` show up on the proxy, already typed as the client sees them: always `async`, with a single payload, whether or not the server method is `async`.

| Server method                                     | On the client                                    |
| ------------------------------------------------- | ------------------------------------------------ |
| `increment() { this.state.count++ }`              | `() => Promise<void>`                            |
| `total(p: { from: number }): number`              | `(payload: { from: number }) => Promise<number>` |
| `remove(p: { id: string }, caller: ActionCaller)` | `(payload: { id: string }) => Promise<void>`     |

Keep `as const` on `publicActions`: without it TypeScript forgets the names and every method of your class is suggested (the server still rejects the ones not listed).

`$call`, `$callAndWait` and `$fire` take the action by name and follow the same types.

### Errors

A failed action rejects with a `LiveError`. Decide by its `code`, not by the text:

```tsx
import { isLiveError } from '@fluxstack/live-react'

try {
  await shop.buy()
} catch (error) {
  if (isLiveError(error, 'OUT_OF_STOCK')) showSoldOut()
  else throw error
}
```

The last failure is also in `shop.$error` (text) and `shop.$errorCode` (e.g. `'AUTH_DENIED'`).

### Broadcasts

`$onBroadcast` receives the events the server class declares in its third generic (`LiveComponent<State, Private, Events>`):

```tsx
const chat = Live.use(Chat, { room: 'lobby' })

chat.$onBroadcast((event) => {
  if (event.type === 'message') console.log(event.data.text)
})
```

## API

### `<LiveComponentsProvider>`

Wraps your app and manages the WebSocket connection:

```tsx
;<LiveComponentsProvider
  url="ws://localhost:3000/api/live/ws"
  autoConnect={true}
  reconnectInterval={1000}
  debug={false}
  auth={{ token: 'jwt-token', provider: 'jwt' }}
>
  {children}
</LiveComponentsProvider>
```

### `Live.use(ComponentClass, options?)`

Mount a Live Component and get a reactive proxy:

```tsx
const component = Live.use(MyComponent, {
  room: 'optional-room',
  initialState: { count: 0 },
})

// Reactive state (triggers re-render on change)
component.$state.count

// Connection & loading status
component.$connected // WebSocket open?         (transport-level)
component.$ready // WebSocket open AND      (use this to gate actions)
// server-side mount done
component.$status // detailed lifecycle phase
component.$loading
component.$error

// Call server actions (typed from the class)
await component.increment()
await component.sendMessage({ text: 'Hello' })
```

### Wait for `$ready` before calling actions

`$connected` reflects only the underlying WebSocket. Live Components have a
**second lifecycle step** — the server has to create the component instance
and respond with its `componentId` — that runs **after** the WebSocket
opens. Between those two events there's a brief window where `$connected`
is already `true` but the component isn't mounted yet, and any action call
will throw.

```tsx
// ❌ wrong — racy: actions fire during the "mounting" window
useEffect(() => {
  if (!hunt.$connected) return
  hunt.move({ lat, lng }) // → "component not mounted yet"
}, [hunt.$connected])

// ✅ correct — waits until the server-side mount completes
useEffect(() => {
  if (!hunt.$ready) return
  hunt.move({ lat, lng })
}, [hunt.$ready])
```

`$ready` is `true` iff `$status === 'synced'`. The full status progression:

| `$status`      | meaning                                                |
| -------------- | ------------------------------------------------------ |
| `connecting`   | WebSocket still opening (or down)                      |
| `reconnecting` | WebSocket open; restoring state from before disconnect |
| `loading`      | mount request in flight                                |
| `mounting`     | WebSocket open, waiting for the server `componentId`   |
| `error`        | mount failed                                           |
| `synced`       | **`$ready === true`** — safe to call actions           |

If you call an action before `$ready`, the error message distinguishes the
two failure modes (`WebSocket is not connected` vs `component '<name>' is
not mounted yet`) so you can tell which signal to wait on.

### `useLiveComponent(name, initialState, options?)`

Same proxy, by component name, for when the class is not available on the client (actions are not typed):

```tsx
const counter = useLiveComponent('Counter', { count: 0 })

if (!counter.$ready) return <Spinner />     // gate actions on $ready, not $connected
await counter.$call('increment')
```

### `$field(name, options?)`

Form field binding with automatic sync:

```tsx
const form = Live.use(MyForm)

// Sync on blur
<input {...form.$field('name', { syncOn: 'blur' })} />

// Sync on change with debounce
<input {...form.$field('email', { syncOn: 'change', debounce: 500 })} />

// Manual sync
await form.$sync()
```

Text typed before the component is mounted stays in the field and is sent as soon as it mounts.

### Server rendering

`Live.use()` renders on the server with `defaultState` + `initialState` (no connection, no `localStorage`) and hydrates without mismatches. Until it mounts, `$componentId` is `null` and actions reject with `NOT_CONNECTED` / `NOT_MOUNTED`. Both states end up in public HTML: never put protected data in them.

### `useChunkedUpload(componentId, options)`

File upload over WebSocket (`useLiveChunkedUpload(live, options?)` wires the same hook to a server upload component):

```tsx
import { useChunkedUpload, useLiveComponents } from '@fluxstack/live-react'

const { sendMessageAndWait } = useLiveComponents()
const { uploadFile, progress, uploading, error } = useChunkedUpload(componentId, {
  chunkSize: 64 * 1024,
  sendMessageAndWait,
})

<input type="file" onChange={e => e.target.files && uploadFile(e.target.files[0])} />
<p>Progress: {progress}%</p>
```

### `useLiveComponents()`

Access the connection context:

```tsx
const { connected, sendMessage } = useLiveComponents()
```

## State Management

Uses [Zustand](https://github.com/pmndrs/zustand) internally for reactive state. Each component gets its own store, ensuring efficient re-renders — only components that use changed state re-render.

## Requirements

- React `>=18.0.0`
- Zustand `>=4.0.0`

## License

MIT
