// @fluxstack/live-client/testing
//
// A real LiveServer in memory, with real clients connected to it: every check a
// connection goes through in production (auth, publicActions, schemas, rooms,
// signed state) runs here too. No browser, no ports. Works in `bun test` and Vitest.
//
//   const live = await testLive({ components: [LivePoll] })
//   const ana = await live.connect({ user: { id: 'ana', roles: ['admin'] } })
//   const poll = await ana.mount(LivePoll)
//   await poll.call('voteCoffee')
//   expect(poll.state.coffee).toBe(1)
//   await live.close()

import { AuthenticatedContext, LiveServer } from '@fluxstack/live'
import type {
  GenericWebSocket,
  LiveAuthSession,
  LiveServerOptions,
  LiveTransport,
  WebSocketConfig,
} from '@fluxstack/live'
import { LiveComponentHandle } from '../component'
import { LiveConnection, type LiveAuthOptions, type LiveConnectionOptions } from '../connection'
import { clientMessages } from '../protocol'
import { RoomManager, type RoomHandle, type RoomServerMessage } from '../rooms'
import type { ClientTransport, ClientTransportEndpoints, ClientTransportHandlers } from '../transports'

type ComponentClass = NonNullable<LiveServerOptions['components']>[number]

/** State type of a component class; a component mounted by name gets a loose record. */
type StateOf<C> = C extends { prototype: { state: infer S } }
  ? S extends object
    ? S
    : Record<string, unknown>
  : Record<string, unknown>

const TEST_PROVIDER = 'fluxstack-testing'
const ROOM_MESSAGES = new Set(['ROOM_EVENT', 'ROOM_STATE', 'ROOM_SYSTEM', 'ROOM_JOINED', 'ROOM_LEFT'])

/** Waits until `check` returns something truthy. Fails after `timeout` ms, naming `what`. */
export async function until(check: () => unknown, what = 'condition', timeout = 4000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`testLive: timed out waiting for ${what}`)
    await new Promise<void>((resolve) => setTimeout(resolve, 2))
  }
}

/** Server and clients joined in memory. Frames keep their order and arrive on a later tick, as on a socket. */
class MemoryNet implements LiveTransport {
  private config: WebSocketConfig | null = null
  /** Frames sent and not yet delivered, in both directions. */
  inFlight = 0
  private open = new Set<() => void>()

  /** Connection loss on every open connection. */
  dropAll(): void {
    for (const drop of [...this.open]) drop()
  }

  registerWebSocket(config: WebSocketConfig): void {
    this.config = config
  }
  registerHttpRoutes(): void {}

  link(isOffline: () => boolean): { transport: ClientTransport; drop: () => void } {
    const config = this.config
    if (!config) throw new Error('testLive: server not started')
    let handlers: ClientTransportHandlers | null = null
    let state: 'idle' | 'connecting' | 'open' | 'closed' = 'idle'

    const later = (run: () => void) => {
      this.inFlight++
      setTimeout(() => {
        this.inFlight--
        run()
      }, 0)
    }
    const close = (code = 1000, reason = '') => {
      if (state === 'closed') return
      const wasOpen = state === 'open'
      state = 'closed'
      this.open.delete(drop)
      if (wasOpen) void config.onClose(socket, code, reason)
      handlers?.onClose(code, reason)
    }
    const socket: GenericWebSocket = {
      get readyState() {
        return state === 'open' ? (1 as const) : (3 as const)
      },
      remoteAddress: '127.0.0.1',
      data: undefined as unknown as GenericWebSocket['data'],
      send(data: string | ArrayBuffer | Uint8Array) {
        const frame = typeof data === 'string' ? data : new Uint8Array(data).slice().buffer
        later(() => {
          if (state === 'open') handlers?.onMessage(frame)
        })
      },
      close,
    }

    const transport: ClientTransport = {
      kind: 'memory',
      get isOpen() {
        return state === 'open'
      },
      get isConnecting() {
        return state === 'connecting'
      },
      open(h: ClientTransportHandlers) {
        handlers = h
        state = 'connecting'
        later(() => {
          if (state !== 'connecting') return
          if (isOffline()) return close(1006, 'offline')
          state = 'open'
          h.onOpen()
          void config.onOpen(socket)
        })
      },
      send(data: string | ArrayBuffer) {
        if (state !== 'open') throw new Error('closed')
        later(() => {
          if (state === 'open') void config.onMessage(socket, data, typeof data !== 'string')
        })
      },
      close,
    }
    const drop = () => close(1006, 'dropped')
    this.open.add(drop)
    return { transport, drop }
  }
}

export interface TestRoomEvent {
  room: string
  event: string
  data: unknown
}

export interface TestMountOptions<TState extends object> {
  /** Sent as the props of the mount, as `Live.use(X, { initialState })` does. */
  initialState?: Partial<TState>
  /** Default room of the component. */
  room?: string
}

/** A component mounted by a test client. */
export interface TestComponent<TState extends object> {
  /** State as the browser would have it now. */
  readonly state: Readonly<TState>
  readonly mounted: boolean
  readonly componentId: string | null
  /** Last error received (failed mount, refused action). */
  readonly error: string | null
  /** Room events that reached this component, oldest first. */
  readonly events: TestRoomEvent[]
  /** The underlying handle of `@fluxstack/live-client`. */
  readonly handle: LiveComponentHandle<TState>
  /**
   * Calls an action and resolves with its return value. The state changes the action made have
   * already arrived when it resolves. Rejects when the server refuses or the action throws.
   */
  call<R = unknown>(action: string, payload?: unknown): Promise<R>
  /** Writes one field of the state from the client, as `$field` and `$set` do. */
  set<K extends keyof TState & string>(field: K, value: TState[K]): Promise<void>
  /** Subscribes to state changes. Returns an unsubscribe function. */
  onStateChange(callback: (state: TState, delta: Partial<TState> | null) => void): () => void
  /** Resolves when the state passes `check`: use it for changes made by other clients. */
  waitFor(check: (state: Readonly<TState>) => unknown, what?: string): Promise<void>
  /** A room, as `$room(id)` in the browser: `join()`, `emit()`, `on()`, `state`. */
  room(roomId: string): RoomHandle
  unmount(): Promise<void>
}

export interface TestClient {
  /** The underlying connection of `@fluxstack/live-client`. */
  readonly connection: LiveConnection
  readonly connected: boolean
  /** Mounts a component, by class or by name, and resolves when it is mounted. */
  mount<C extends ComponentClass | string>(
    component: C,
    options?: TestMountOptions<StateOf<C>>,
  ): Promise<TestComponent<StateOf<C>>>
  /**
   * Connection loss. The client reconnects by itself and its components resume; the promise
   * resolves when they are back. Not awaiting it lets the test look at the time in between.
   */
  drop(): Promise<void>
  /** Connection loss that lasts until `goOnline()`. */
  goOffline(): void
  /** Ends `goOffline()`; resolves when the components are back. */
  goOnline(): Promise<void>
  /** Logs in as another user, or out with no argument, on the same connection. */
  login(user?: LiveAuthSession): Promise<void>
  /** Closes the connection for good. */
  close(): void
}

export interface TestConnectOptions {
  /** The connection is logged in as this user, through a test auth provider. */
  user?: LiveAuthSession
  /** Credentials for an auth provider of yours, registered with `live.server.useAuth()`. */
  auth?: LiveAuthOptions
  /** Extra options for the `LiveConnection`. */
  connection?: Omit<LiveConnectionOptions, 'transport' | 'auth' | 'url'>
}

export interface TestLive {
  /** The real server: `server.useAuth()`, `server.registry`, and so on. */
  readonly server: LiveServer
  /** Opens a connection and resolves when it is ready (and logged in, with `user`). */
  connect(options?: TestConnectOptions): Promise<TestClient>
  /**
   * For the screen under test: `<LiveComponentsProvider transport={live.transport}>`, or
   * `new LiveConnection({ transport: live.transport })`.
   */
  readonly transport: (endpoints?: ClientTransportEndpoints) => ClientTransport
  /** Connection loss on every open connection, the ones of `transport` included. They reconnect. */
  drop(): void
  /**
   * Resolves when no frame is on its way, in either direction, and every state signature was sent.
   * Use it for "nothing else arrives" checks, and before `drop()` when the test looks at the state
   * the component resumes with.
   */
  settle(): Promise<void>
  /** Closes every client and shuts the server down. */
  close(): Promise<void>
}

export type TestLiveOptions = Omit<LiveServerOptions, 'transport'>

/** Starts a real `LiveServer` in memory. Call `close()` at the end of the test. */
export async function testLive(options: TestLiveOptions = {}): Promise<TestLive> {
  const net = new MemoryNet()
  const users = new Map<string, LiveAuthSession>()
  const clients = new Set<TestClient>()
  let userSeq = 0

  const server = new LiveServer({
    ...options,
    // The signed state a dropped client resumes from is renewed at most once per interval (1 s in
    // production): short here, so `settle()` can wait for it.
    stateSignature: { renewInterval: 5, ...options.stateSignature },
    transport: net,
  })
  await server.start()

  let providerRegistered = false
  const credentialsFor = (user: LiveAuthSession): LiveAuthOptions => {
    // Only when a test asks for a user: a server with no provider at all stays as the test set it up.
    if (!providerRegistered) {
      providerRegistered = true
      // biome-ignore lint/correctness/useHookAtTopLevel: `useAuth` is a LiveServer method, not a React hook
      server.useAuth({
        name: TEST_PROVIDER,
        async authenticate(credentials) {
          const known = typeof credentials.testUser === 'string' ? users.get(credentials.testUser) : undefined
          return known ? new AuthenticatedContext(known) : null
        },
      })
    }
    const key = `user-${++userSeq}`
    users.set(key, user)
    return { provider: TEST_PROVIDER, testUser: key }
  }

  const settle = async () => {
    let quiet = 0
    while (quiet < 3) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      quiet = net.inFlight === 0 && server.registry.pendingSignatureRenewals === 0 ? quiet + 1 : 0
    }
  }

  async function connect(connectOptions: TestConnectOptions = {}): Promise<TestClient> {
    let offline = false
    let current: { drop: () => void } | null = null
    const components = new Set<{ readonly mounted: boolean }>()
    let auth = connectOptions.user ? credentialsFor(connectOptions.user) : connectOptions.auth

    const connection = new LiveConnection({
      heartbeatInterval: 60_000,
      reconnectInterval: 5,
      ...connectOptions.connection,
      url: 'ws://live.test/api/live/ws',
      ...(auth ? { auth: () => auth } : {}),
      transport: () => {
        const link = net.link(() => offline)
        current = link
        return link.transport
      },
    })

    const back = async () => {
      await until(() => connection.state.connected, 'the connection to come back')
      await connection.whenAuthSettled()
      await until(() => [...components].every((handle) => handle.mounted), 'the components to resume')
    }

    const client: TestClient = {
      connection,
      get connected() {
        return connection.state.connected
      },
      async mount<C extends ComponentClass | string>(component: C, mountOptions: TestMountOptions<StateOf<C>> = {}) {
        const name =
          typeof component === 'string' ? component : (component as ComponentClass).componentName || component.name
        const handle = new LiveComponentHandle<StateOf<C>>(connection, name, {
          initialState: mountOptions.initialState,
          room: mountOptions.room,
          autoMount: false,
        })
        const events: TestRoomEvent[] = []
        const roomListeners = new Set<(message: RoomServerMessage) => void>()
        const rooms = new RoomManager({
          componentId: null,
          defaultRoom: mountOptions.room,
          sendMessage: (message) => connection.sendMessage(message),
          sendMessageAndWait: (message, timeout) => connection.sendMessageAndWait(message, timeout),
          onMessage: (handler) => {
            roomListeners.add(handler)
            return () => roomListeners.delete(handler)
          },
          onBinaryMessage: (handler) => connection.registerRoomBinaryHandler(handler),
          onEvent: (room, event, data) => {
            if (event !== '$state:change') events.push({ room, event, data })
          },
        })
        let stopRoomMessages: (() => void) | null = null
        handle.onMount((componentId) => {
          stopRoomMessages?.()
          rooms.setComponentId(componentId)
          stopRoomMessages = connection.registerComponent(componentId, (message) => {
            if (!ROOM_MESSAGES.has(message.type)) return
            for (const listener of roomListeners) listener(message as unknown as RoomServerMessage)
          })
        })

        await handle.mount()
        components.add(handle)

        const mounted: TestComponent<StateOf<C>> = {
          handle,
          events,
          get state() {
            return handle.state
          },
          get mounted() {
            return handle.mounted
          },
          get componentId() {
            return handle.componentId
          },
          get error() {
            return handle.error
          },
          call: (action, payload) => handle.call(action, payload ?? {}),
          async set(field, value) {
            const componentId = handle.componentId
            if (!componentId) throw new Error(`testLive: cannot set '${field}', the component is not mounted`)
            // O mesmo pedido de `$field` e `$set`: assim o teste recusa o que o navegador recusaria.
            await connection.sendMessageAndWait(
              clientMessages.callAction(componentId, 'setValue', { key: field, value }),
            )
          },
          onStateChange: (callback) => handle.onStateChange(callback),
          waitFor: (check, what = 'the state') => until(() => check(handle.state), what),
          room: (roomId) => rooms.createHandle(roomId),
          async unmount() {
            components.delete(handle)
            stopRoomMessages?.()
            rooms.disposeAll()
            await handle.unmount()
          },
        }
        return mounted
      },
      drop() {
        current?.drop()
        return back()
      },
      goOffline() {
        offline = true
        current?.drop()
      },
      goOnline() {
        offline = false
        connection.reconnect()
        return back()
      },
      async login(user) {
        auth = user ? credentialsFor(user) : undefined
        await connection.authenticate(auth ?? {})
      },
      close() {
        clients.delete(client)
        connection.destroy()
      },
    }

    clients.add(client)
    await until(() => connection.state.connectionId, 'the connection')
    await connection.whenAuthSettled()
    return client
  }

  return {
    server,
    connect,
    transport: () => net.link(() => false).transport,
    drop: () => net.dropAll(),
    settle,
    async close() {
      for (const client of [...clients]) client.close()
      await server.shutdown()
    },
  }
}
