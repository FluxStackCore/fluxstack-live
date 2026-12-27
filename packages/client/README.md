# @fluxstack/live-client

Framework-agnostic browser client for `@fluxstack/live`.

Works with any UI framework (React, Vue, Svelte, vanilla JS) or no framework at all. For React-specific bindings, see `@fluxstack/live-react`.

## Installation

### NPM/Bun

```bash
bun add @fluxstack/live-client
```

### Browser (IIFE)

```html
<script src="/live-client.js"></script>
<script>
  const counter = FluxstackLive.useLive('Counter', { count: 0 })
</script>
```

The IIFE bundle is served automatically by any transport adapter at `/live-client.js`.

## Quick Start

### Vanilla JS (useLive)

```typescript
import { useLive, onConnectionChange } from '@fluxstack/live-client'

// Mount a component (uses singleton connection)
const counter = useLive('Counter', { count: 0 })

// Listen for state changes
counter.on((state) => {
  document.getElementById('count')!.textContent = String(state.count)
})

// Call server actions
document.getElementById('btn')!.onclick = () => counter.call('increment')

// Connection status
onConnectionChange((connected) => {
  console.log(connected ? 'Online' : 'Offline')
})
```

### Manual Connection

```typescript
import { LiveConnection, LiveComponentHandle } from '@fluxstack/live-client'

const conn = new LiveConnection({
  url: 'ws://localhost:3000/api/live/ws',
  reconnectInterval: 1000,
})
// Connects automatically (autoConnect defaults to true)

const counter = new LiveComponentHandle(conn, 'Counter', {
  initialState: { count: 0 },
})

counter.onStateChange((state) => console.log('Count:', state.count))
await counter.call('increment') // the component must be mounted first
```

## API

### `useLive(componentName, defaultState, options?)`

High-level API using a shared connection singleton:

```typescript
const handle = useLive('Counter', { count: 0 }, {
  url: 'ws://localhost:3000/api/live/ws',  // Auto-detected if omitted
  room: 'my-room',                          // Optional room
  autoMount: true,                          // Mount when connected (default)
})

handle.on(state => { ... })    // State change listener
handle.call('action', payload) // Call server action
handle.destroy()               // Unmount component
```

### `onConnectionChange(callback)`

Subscribe to connection status changes:

```typescript
const unsubscribe = onConnectionChange(connected => { ... })
```

### `getConnection()`

Access the shared connection singleton:

```typescript
const conn = getConnection()
```

### `LiveConnection`

WebSocket connection manager with auto-reconnect, state rehydration, and message routing:

```typescript
const conn = new LiveConnection({
  url: 'ws://localhost:3000/api/live/ws',
  reconnectInterval: 1000,
  auth: {
    token: 'my-jwt-token',
    provider: 'jwt',
  },
})
```

### `LiveComponentHandle`

Handle to a remote component. Manages mounting, state updates, and action calls:

```typescript
const handle = new LiveComponentHandle(conn, 'Counter', {
  initialState: { count: 0 },
  room: 'optional-room',
})

handle.onStateChange(state => { ... })  // State listener
handle.call('action', payload)          // Call action
handle.state                            // Current state
handle.mounted                          // Mounted on the server?
handle.destroy()                        // Unmount
```

### `RoomManager`

Client-side room event management:

```typescript
const rooms = new RoomManager({
  componentId,                                                      // server-assigned component ID
  sendMessage: msg => conn.sendMessage(msg),
  sendMessageAndWait: (msg, timeout) => conn.sendMessageAndWait(msg, timeout),
  onMessage: subscribeToRoomMessages,                               // (handler) => unsubscribe
})
const room = rooms.createHandle('chat-room')
await room.join()
room.on('message:new', data => { ... })
room.emit('typing', { user: 'Alice' })
await room.leave()
```

### `ChunkedUploader`

Stream file uploads over WebSocket:

```typescript
const uploader = new ChunkedUploader(componentId, {
  chunkSize: 64 * 1024,
  sendMessageAndWait: (msg, timeout) => conn.sendMessageAndWait(msg, timeout),
  onProgress: (progress) => { ... },
})
await uploader.uploadFile(file)
```

### State Persistence

```typescript
import { persistState, getPersistedState, clearPersistedState } from '@fluxstack/live-client'

persistState(true, 'Counter', signedState) // (enabled, componentName, signedState, room?, userId?)
const saved = getPersistedState(true, 'Counter')
clearPersistedState(true, 'Counter')
```

## Browser IIFE Build

The package includes a pre-built browser bundle at `dist/live-client.browser.global.js` that exposes a `FluxstackLive` global with all exports. Transport adapters serve this automatically at `/live-client.js`.

## License

MIT
