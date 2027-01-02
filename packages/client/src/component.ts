// @fluxstack/live/client - LiveComponentHandle
//
// High-level vanilla JS wrapper for live components.
// Equivalent to Live.use() in @fluxstack/live/react but without React.
//
// Usage:
//   const connection = new LiveConnection({ url: 'ws://...' })
//   const counter = new LiveComponentHandle(connection, 'Counter', { count: 0 })
//   counter.onStateChange((state) => updateUI(state))
//   await counter.mount()
//   await counter.call('increment')

import type { AnyLiveErrorCode, SignedState, WebSocketResponse } from '@fluxstack/live'
import { accessOf, MOUNT_TIMEOUT_MS, type LiveConnection, type LiveConnectionState } from './connection'
import { isLiveError, LiveError, responseError } from './errors'
import {
  clientMessages,
  readBroadcast,
  readErrorCode,
  readErrorMessage,
  readMountResult,
  readRehydrateResult,
  readStateDelta,
  readStateRehydrated,
  readStateUpdate,
  toRecord,
} from './protocol'
import { signatureReader } from './signature'
import type { PendingFields, PendingFieldsHost } from './pendingFields'
import type { SavedState } from './persistence'
import { applyDelta, applyDeltaInPlace, stateSync } from './state'
import { componentRooms, type ComponentRooms } from './component-rooms'
import type {
  InferRoomEvents,
  InferRoomPresence,
  InferRoomState,
  RoomHandle,
  RoomManager,
  RoomManagerOptions,
} from './rooms'

/** Um erro num ouvinte do app não impede os outros, nem vira falha do mount. */
function guard(run: () => void): void {
  try {
    run()
  } catch (error) {
    console.error('[Live] a listener threw:', error)
  }
}

/** O que, na conexão, decide montar de novo. */
function seenIn({ connected, connectionId, authenticated, auth }: LiveConnectionState) {
  return { connected, connectionId, access: accessOf(authenticated, auth.session) }
}

/** What a handle uses of the connection. A framework may pass a stand-in that gets the real one later. */
export type HandleConnection = Pick<
  LiveConnection,
  | 'state'
  | 'onStateChange'
  | 'sendMessage'
  | 'sendMessageAndWait'
  | 'sendRoomWrite'
  | 'registerComponent'
  | 'registerBinaryHandler'
  | 'registerRoomBinaryHandler'
  | 'whenAuthSettled'
  | 'getTransport'
>

/** Como `Required`, mas também remove o `| undefined` explícito (valores já com default aplicado). */
type Resolved<T> = { [K in keyof T]-?: Exclude<T[K], undefined> }

export interface LiveComponentOptions<TState extends object = Record<string, unknown>> {
  /** Initial state to merge with server defaults */
  initialState?: Partial<TState> | undefined
  /** Room to join on mount */
  room?: string | undefined
  /** User ID for component isolation */
  userId?: string | undefined
  /** Auto-mount when connection is ready. Default: true */
  autoMount?: boolean | undefined
  /** Enable debug logging. Default: false */
  debug?: boolean | undefined
}

/**
 * For the package of a framework, which draws a screen from the handle; an app does not need it.
 *
 * With a binding, the handle does nothing until `start()`, so a component that is only rendered on
 * the server never mounts. A failure is only in `error`: `mount()` without a connection waits for
 * one, and never rejects. A refused component is asked for again on the next connection, or when the
 * user or their roles change, and not every time something happens to the connection.
 */
export interface LiveBinding<TState extends object = Record<string, unknown>>
  extends Pick<RoomManagerOptions, 'onPresence' | 'onPresenceRead' | 'onState' | 'onStateRead'> {
  /** `mounted`, `mounting`, `rehydrating`, `componentId`, `error`, `errorCode`, `signedState` or `fields` may have changed. */
  onChange(): void
  /** The state object of the screen: the handle changes it in place, so it is the same one all along. */
  state?: TState | undefined
  /**
   * Where the signed state of each room is kept for a reload: see `savedState()`. `null` never resumes,
   * not even after a lost connection.
   */
  saved: ((room: string | undefined, initialState: Partial<TState>) => SavedState) | null
  /** `(host) => new PendingFields(host)`, for a screen that writes fields: see `LiveComponentHandle.fields`. */
  fields?: ((host: PendingFieldsHost<keyof TState>) => PendingFields<keyof TState>) | undefined
  /** The state came back from the signed one, after a lost connection or a reload. */
  onRehydrate?: (() => void) | undefined
  /** Mounted from scratch: not called when the component came back from the signed state. */
  onMounted?: (() => void) | undefined
  /** It was mounted, and the connection was lost. */
  onLost?: (() => void) | undefined
  /** The server changed the state after the mount. Every change makes a new object, unless there is `state`. */
  onUpdate?: ((state: TState, previous: TState) => void) | undefined
  /** `broadcast()` of the server, for this component or its room. */
  onBroadcast?: ((event: { type: string; data: unknown }) => void) | undefined
  /** What to send with the next mount, for a screen whose props change. */
  mountWith?: (() => { props: object; userId?: string | undefined; debugLabel?: string | undefined }) | undefined
  /** A whole state from the server takes the place of the one here, instead of being laid over it. */
  replaceState?: boolean | undefined
}

type StateChangeCallback<TState> = (state: TState, delta: Partial<TState> | null) => void
type ErrorCallback = (error: string) => void

/**
 * High-level handle for a live component instance.
 * Manages mount lifecycle, state sync, and action calling.
 * Framework-agnostic — works with vanilla JS, Vue, Svelte, etc.
 */
export class LiveComponentHandle<TState extends object = Record<string, unknown>> {
  private connection: HandleConnection
  private componentName: string
  private options: Resolved<Omit<LiveComponentOptions<TState>, 'initialState' | 'room' | 'userId'>> & {
    initialState: Partial<TState>
    room?: string | undefined
    userId?: string | undefined
  }

  private _componentId: string | null = null
  private _state: TState
  private _mounted = false
  private _mounting = false
  private _rehydrating = false
  private _error: string | null = null
  private _errorCode: AnyLiveErrorCode | null = null
  private _signedState: SignedState | null = null
  /** Recusado por falta de acesso: quem decide tentar de novo é o login, e não a conexão. */
  private denied = false
  /** Já pediu para montar: daqui em diante o estado inicial da tela não muda mais quem o componente é. */
  private _begun = false

  /**
   * With `LiveBinding.fields`: what the screen changed and the server has not accepted yet. It is sent before an
   * action, when the component mounts and before it leaves, and never to the component of another room.
   */
  readonly fields: PendingFields<keyof TState> | null
  /** O registro da sala atual. */
  private saved: SavedState | null
  private failure: unknown = null
  /** A falha em `error`, quando veio de um campo: some quando um envio posterior é aceito. */
  private fieldFailure: unknown = null

  private stateListeners = new Set<StateChangeCallback<TState>>()
  private errorListeners = new Set<ErrorCallback>()
  private mountListeners = new Set<(componentId: string) => void>()
  /** Uma operação de lista não encaixou no que há aqui: pede o estado inteiro, uma vez por rajada. */
  private sync = stateSync(() => {
    if (this._componentId) this.connection.sendMessage(clientMessages.sync(this._componentId)).catch(() => {})
  })
  private signatures = signatureReader((payload) => {
    if (this._componentId)
      this.connection.sendMessage(clientMessages.signaturePatches(this._componentId, payload)).catch(() => {})
  })
  private unregisterComponent: (() => void) | null = null
  private rooms: ComponentRooms
  private roomEventListeners = new Set<(roomId: string, event: string, data: unknown) => void>()
  private binaryDecoder: ((buffer: Uint8Array) => Partial<TState>) | null = null
  private unregisterBinary: (() => void) | null = null
  /** Deve estar montado sempre que houver conexão. */
  private wanted: boolean
  /** `unmount()` pedido, e nenhum `mount()` depois: o que o servidor ainda responder é desfeito. */
  private gaveUp = false
  /** Houve um `unmount()` e nada montou depois: o próximo mount começa do zero, sem o estado assinado. */
  private fresh = false
  /** Último id dado pelo servidor; vai no pedido de retomada, e o servidor só o repete. */
  private lastId: string | null = null
  /** `connectionId` em que o componente atual foi montado. */
  private boundTo: string | null = null
  private seen: { connected: boolean; connectionId: string | null; access: string | null }
  /** Estado inicial em JSON, quando as mudanças alteram o objeto da tela. */
  private pristine: string | undefined
  /** O pedido em andamento, enquanto `_mounting`. */
  private underway: Promise<void> = Promise.resolve()
  private destroyed = false
  private unsubConnection: (() => void) | null = null

  constructor(
    connection: HandleConnection,
    componentName: string,
    options: LiveComponentOptions<TState> = {},
    private readonly binding?: LiveBinding<TState>,
  ) {
    this.connection = connection
    this.componentName = componentName
    this._state = binding?.state ?? ((options.initialState ?? {}) as TState)
    if (binding?.state) this.pristine = JSON.stringify(options.initialState ?? {})

    this.options = {
      initialState: options.initialState ?? {},
      room: options.room,
      userId: options.userId,
      autoMount: options.autoMount ?? true,
      debug: options.debug ?? false,
    }

    this.rooms = componentRooms(connection, {
      defaultRoom: options.room,
      onEvent: (roomId, event, data) => {
        for (const cb of this.roomEventListeners) guard(() => cb(roomId, event, data))
      },
      onPresence: binding?.onPresence,
      onPresenceRead: binding?.onPresenceRead,
      onState: binding?.onState,
      onStateRead: binding?.onStateRead,
    })
    this.fields =
      binding?.fields?.({
        target: () =>
          this._componentId && connection.state.connected ? { id: this._componentId, room: this.options.room } : null,
        send: (id, key, value) =>
          connection.sendMessageAndWait(clientMessages.callAction(id, 'setValue', { key, value }), 5000),
        notReady: () =>
          connection.state.connected
            ? new LiveError('NOT_MOUNTED', 'Cannot send the fields: component not mounted')
            : new LiveError('NOT_CONNECTED', 'Cannot send the fields: not connected'),
        onChange: () => this.changed(),
        onError: (error) => this.setFailure((this.fieldFailure = error)),
        onRecovered: () => {
          if (this.failure === this.fieldFailure) this.setFailure(null)
        },
      }) ?? null
    this.saved = binding?.saved?.(options.room, options.initialState ?? {}) ?? null
    this.wanted = this.options.autoMount
    this.seen = seenIn(connection.state)
    // Uma tela pode ser desenhada e descartada sem nunca aparecer: até o `start()`, nada fica ligado na conexão.
    if (binding) this.rooms.manager.destroy()
    else this.start()
  }

  /** Follows the connection from here on, and mounts if it should. Called by who passes a `binding`. */
  start(): void {
    if (this.unsubConnection || this.destroyed) return
    this.rooms.manager.resubscribe()
    this.seen = seenIn(this.connection.state)
    this.unsubConnection = this.connection.onStateChange((state) => this.follow(state))
    if (this.seen.connected) this.resume()
  }

  /** The opposite of `start()`: leaves the server, and keeps what is needed to come back with the same state. */
  stop(): void {
    if (!this.unsubConnection) return
    this.unsubConnection()
    this.unsubConnection = null
    const componentId = this._componentId
    if (componentId) {
      this.cleanup()
      void this.release(componentId, this.options.room)
    }
    this.rooms.manager.destroy()
  }

  private follow(state: LiveConnectionState): void {
    const before = this.seen
    const now = (this.seen = seenIn(state))
    if (this._mounted) {
      // O componente do servidor morreu com a conexão.
      if (!now.connected || (this.boundTo && now.connectionId && now.connectionId !== this.boundTo)) {
        this.cleanup()
        guard(() => this.binding?.onLost?.())
      } else this.boundTo ??= now.connectionId
    }
    if (!now.connected) return
    if (!this.binding) {
      this.resume()
      return
    }
    // Recusado por falta de acesso: tenta quando outro usuário entrar, ou os papéis deste mudarem.
    const mayRetry = this.denied
      ? now.access !== null && now.access !== before.access
      : !before.connected || now.connectionId !== before.connectionId
    if (mayRetry) this.resume()
  }

  // ── Getters ──

  /** Current component state */
  get state(): Readonly<TState> {
    return this._state
  }

  /** Server-assigned component ID (null before mount) */
  get componentId(): string | null {
    return this._componentId
  }

  /** Whether the component has been mounted */
  get mounted(): boolean {
    return this._mounted
  }

  /** Whether the component is currently mounting */
  get mounting(): boolean {
    return this._mounting
  }

  /** Whether it is coming back from the signed state, after a lost connection or a reload */
  get rehydrating(): boolean {
    return this._rehydrating
  }

  /** Whether it ever asked to mount: until then, `setInitialState()` works */
  get begun(): boolean {
    return this._begun
  }

  /** Last error message */
  get error(): string | null {
    return this._error
  }

  /** Code of `error`, such as `'AUTH_DENIED'` */
  get errorCode(): AnyLiveErrorCode | null {
    return this._errorCode
  }

  /**
   * signedState mais recente emitido pelo servidor (mount, STATE_UPDATE ou a
   * renovação throttled `STATE_SIGNATURE`). É o que se deve persistir e reenviar
   * num `clientMessages.rehydrate(...)` para retomar do estado atual.
   */
  get signedState(): SignedState | null {
    return this._signedState
  }

  // ── Lifecycle ──

  /** Monta, ou retoma o último estado assinado, se houver. A falha chega por `onError`. */
  private resume(): void {
    if (!this.wanted || this._mounted || this._mounting || this.stopped) return
    this.underway = this.attempt()
    this.underway.catch(() => {})
  }

  private attempt(): Promise<void> {
    const signed = this.resumable()
    return signed ? this.rehydrate(signed) : this.requestMount()
  }

  private resumable(): ReturnType<SavedState['read']> {
    if (this.fresh || this.binding?.saved === null) return null
    const { room, userId } = this.options
    if (this._signedState) return { signedState: this._signedState, room, userId }
    return this.saved?.read() ?? null
  }

  /** Retoma um estado assinado; se o servidor o recusar, monta do zero. */
  private async rehydrate({ signedState, room, userId }: NonNullable<ReturnType<SavedState['read']>>): Promise<void> {
    this._mounting = true
    this._rehydrating = true
    this._begun = true
    this.changed()
    const transport = this.connection.getTransport()
    const sameConnection = () => this.connection.state.connected && this.connection.getTransport() === transport
    const moved = this.movedFrom()
    // `unmount()` desiste deste estado: um `mount()` depois dele começa do zero, sem usar esta resposta.
    const abandoned = () => this.fresh || this.stopped || moved()
    try {
      await this.connection.whenAuthSettled()
      if (!abandoned()) {
        if (!sameConnection()) return
        const response = await this.connection.sendMessageAndWait(
          clientMessages.rehydrate(this.lastId ?? `rehydrate-${this.componentName}`, {
            component: this.componentName,
            signedState,
            room,
            userId,
            listOps: true,
          }),
          MOUNT_TIMEOUT_MS,
        )
        const result = readRehydrateResult(response)
        if (!result) throw new Error('Rehydrate failed: malformed server response')
        if (!abandoned()) {
          this.setFailure(null)
          if (result.initialState) this.merge(result.initialState)
          this.bind(result.newComponentId)
          if (result.initialState) this.notifyStateChange(this._state, null)
          guard(() => this.binding?.onRehydrate?.())
          return
        }
        this.release(result.newComponentId, room)
      }
    } catch (err) {
      if (!abandoned()) {
        // Caiu de novo no meio: a próxima conexão tenta outra vez.
        if (!sameConnection()) return
        // Demorou, não recusou: montar do zero agora perderia o estado. A próxima conexão retoma.
        if (isLiveError(err, 'TIMEOUT')) {
          this.setFailure(err)
          this.notifyError(err.message)
          return
        }
        this.log('Rehydrate refused, mounting from scratch', err)
        // Sem permissão agora não quer dizer estado inválido: vale depois de um novo login.
        if (!isLiveError(err, 'AUTH_DENIED')) {
          this._signedState = null
          this.saved?.clear()
        }
      }
    } finally {
      this._mounting = false
      this._rehydrating = false
      this.changed()
    }
    if (!this.unwanted) await (moved() ? this.attempt() : this.requestMount())
  }

  private get unwanted(): boolean {
    return this.destroyed || this.gaveUp || this.stopped
  }

  private get stopped(): boolean {
    return !!this.binding && !this.unsubConnection
  }

  /** Diz se a sala mudou desde agora: a resposta a um pedido feito antes é de um componente da sala antiga. */
  private movedFrom(): () => boolean {
    const { room } = this.options
    return () => this.options.room !== room
  }

  /** Entrega ao componente os campos pendentes da sala dele e o desmonta no servidor. */
  private async release(componentId: string, room: string | undefined): Promise<void> {
    this.fields?.leave(room, (key, value) => {
      const message = clientMessages.callAction(componentId, 'setValue', { key, value }, false)
      this.connection.sendMessage(message).catch(() => {})
    })
    // Sem conexão, o componente já morreu com ela.
    await this.connection.sendMessage(clientMessages.unmount(componentId)).catch(() => {})
  }

  /** Liga o handle a um componente do servidor. */
  private bind(componentId: string): void {
    this._componentId = componentId
    this.lastId = componentId
    this.boundTo = this.connection.state.connectionId
    this._mounted = true
    this.sync.arrived()
    this.signatures.arrived()
    this.wanted = true
    this.fresh = false
    this.denied = false
    this.changed()
    this.bindBinaryDecoder()
    this.rooms.manager.setComponentId(componentId)
    this.unregisterComponent = this.connection.registerComponent(componentId, (msg) => this.handleServerMessage(msg))
    this.fields?.sendDue()
    for (const cb of this.mountListeners) guard(() => cb(componentId))
  }

  /**
   * Called every time the handle is bound to a component on the server: the first mount and each
   * resume after a lost connection, which brings a new id. Returns an unsubscribe function.
   */
  onMount(callback: (componentId: string) => void): () => void {
    this.mountListeners.add(callback)
    return () => {
      this.mountListeners.delete(callback)
    }
  }

  /**
   * Mount the component on the server. While a mount is on its way, resolves (or rejects) with it.
   * After `unmount()` it starts from scratch, also when that interrupted the resume of a lost connection.
   */
  mount(): Promise<void> {
    this.gaveUp = false
    if (this.binding) {
      this.start()
      this.wanted = true
    }
    if (!this._mounting) this.underway = this.requestMount()
    // A tela vê a falha em `error`; sem conexão, monta quando ela abrir.
    return this.binding ? this.underway.catch(() => {}) : this.underway
  }

  private async requestMount(): Promise<void> {
    if (this._mounted || this._mounting) return
    if (!this.connection.state.connected) {
      throw new Error('Cannot mount: not connected')
    }

    this._mounting = true
    this._begun = true
    this.setFailure(null)
    this.log('Mounting...')
    const moved = this.movedFrom()
    const { room } = this.options

    try {
      await this.connection.whenAuthSettled()
      if (this.unwanted || moved()) {
        this._mounting = false
        this.changed()
        return this.unwanted ? undefined : this.attempt()
      }
      const { props, ...who } = this.binding?.mountWith?.() ?? {
        props: this.options.initialState,
        userId: this.options.userId,
      }
      const response = await this.connection.sendMessageAndWait(
        clientMessages.mount(`mount-${this.componentName}`, {
          component: this.componentName,
          props: toRecord(props),
          room,
          ...who,
          listOps: true,
        }),
        MOUNT_TIMEOUT_MS,
      )

      if (!response.success) throw responseError(response, 'Mount failed')

      const result = readMountResult(response)
      if (!result) throw new Error('Mount failed: malformed server response')
      this._mounting = false
      if (this.unwanted || moved()) {
        this.changed()
        void this.release(result.componentId, room)
        return this.unwanted ? undefined : this.attempt()
      }

      if (result.initialState) this.merge(result.initialState)
      if (result.signedState) this.remember(result.signedState)

      // Register for component messages (state updates, deltas, errors)
      this.bind(result.componentId)

      this.log('Mounted', { componentId: this._componentId })
      this.notifyStateChange(this._state, null)
      guard(() => this.binding?.onMounted?.())
    } catch (err) {
      this._mounting = false
      this.changed()
      if (this.unwanted) return
      if (moved()) return this.attempt()
      const message = this.setFailure(err)
      // Pelo texto também: servidores antigos não mandam `code`.
      if (this._errorCode === 'AUTH_DENIED' || message.includes('AUTH_DENIED')) this.denied = true
      this.notifyError(message)
      throw err
    }
  }

  /**
   * Unmount the component from the server. It stays unmounted until `mount()`, also when called while
   * it is mounting or coming back from a lost connection.
   */
  async unmount(): Promise<void> {
    this.gaveUp = true
    this.wanted = false
    this.fresh = true
    if (this.binding) {
      this._signedState = null
      this.changed()
    }
    if (!this._mounted || !this._componentId) return

    this.log('Unmounting...')
    const componentId = this._componentId
    // Antes do envio: um mount() chamado sem esperar por este ainda o veria montado.
    this.cleanup()
    await this.release(componentId, this.options.room)
  }

  /**
   * Changes the room the component was mounted in: the component of the old room leaves, and another is
   * mounted in the new one, also when it was mounting or coming back from a lost connection. The state
   * goes back to the initial one.
   */
  setRoom(room: string | undefined): void {
    const { room: old } = this.options
    if (room === old || this.destroyed) return
    const componentId = this._componentId
    if (componentId) {
      this.cleanup()
      void this.release(componentId, old)
    }
    this.options.room = room
    this.rooms.manager.setDefaultRoom(room)
    this.saved = this.binding?.saved?.(room, this.options.initialState) ?? null
    // O estado assinado é da sala antiga, e nada dela fica na tela, mesmo que a nova recuse.
    this._signedState = null
    this.fields?.keepOnly(room)
    this.setFailure(null)
    this.resetState()
    this.notifyStateChange(this._state, null)
    if (this.connection.state.connected) this.resume()
  }

  /** Until it asks to mount, the component follows the initial state of the screen; afterwards this does nothing. */
  setInitialState(state: Partial<TState>): void {
    if (this._begun) return
    this.options.initialState = state
    if (this.pristine !== undefined) this.pristine = JSON.stringify(state)
    // O registro salvo depende do estado inicial.
    this.saved = this.binding?.saved?.(this.options.room, state) ?? null
    this.resetState()
    this.notifyStateChange(this._state, null)
  }

  /** Turning it off does not unmount what is mounted: it only stops mounting by itself. */
  setAutoMount(autoMount: boolean): void {
    this.wanted = autoMount || this._mounted || this._mounting
    if (this.connection.state.connected) this.resume()
  }

  /** Changes the state of the screen only. The next change from the server is applied over it. */
  updateLocal(updates: Partial<TState>): void {
    if (this.binding?.state) Object.assign(this._state, updates)
    else this._state = { ...this._state, ...updates }
    this.notifyStateChange(this._state, updates)
  }

  /** Destroy the handle and clean up all resources */
  destroy(): void {
    this.destroyed = true
    this.unmount().catch(() => {})
    if (this.unsubConnection) {
      this.unsubConnection()
      this.unsubConnection = null
    }
    this.stateListeners.clear()
    this.errorListeners.clear()
    this.mountListeners.clear()
    this.roomEventListeners.clear()
    this.rooms.manager.disposeAll()
  }

  // ── Rooms ──

  /** For the package of a framework: `createProxy()` and `getJoinedRooms()`. */
  get roomManager(): RoomManager {
    return this.rooms.manager
  }

  /**
   * A room this component is in: `state`, `on()`, `emit()`, and `presence` when the room keeps it.
   * Pass the LiveRoom class as the type: `handle.room<ChatRoom>('chat:lobby').presence`.
   */
  room<T = Record<string, unknown>>(
    roomId: string,
  ): RoomHandle<InferRoomState<T>, InferRoomEvents<T>, InferRoomPresence<T>> {
    // The types come from the class of the server, chosen by the caller.
    return this.rooms.manager.createHandle(roomId) as unknown as RoomHandle<
      InferRoomState<T>,
      InferRoomEvents<T>,
      InferRoomPresence<T>
    >
  }

  /** Every event of every room that reaches this component. Returns an unsubscribe function. */
  onRoomEvent(callback: (roomId: string, event: string, data: unknown) => void): () => void {
    this.roomEventListeners.add(callback)
    return () => {
      this.roomEventListeners.delete(callback)
    }
  }

  // ── Actions ──

  /**
   * Call an action on the server component.
   * Returns the action's return value.
   */
  async call<R = unknown>(action: string, payload: unknown = {}): Promise<R> {
    if (!this._mounted || !this._componentId) {
      throw new LiveError('NOT_MOUNTED', `Cannot call '${action}': component not mounted`)
    }

    this.log(`Calling action: ${action}`, payload)
    // Para a action encontrar no servidor o que está na tela.
    this.fields?.sendDue()

    let response: WebSocketResponse
    try {
      response = await this.connection.sendMessageAndWait(clientMessages.callAction(this._componentId, action, payload))
    } catch (error) {
      // A recusa do servidor também vem num ERROR; a queda e a demora, só aqui.
      if (this.binding) this.setFailure(error)
      throw error
    }

    if (!response.success) {
      const error = responseError(response, `Action '${action}' failed`)
      this.notifyError(this.setFailure(error))
      throw error
    }

    // O retorno da action é definido pelo componente do servidor; o chamador escolhe R.
    return response.result as R
  }

  /**
   * Like `call()`, but resolves with the whole response of the server, sends the payload as it is, and a failure only
   * rejects: it does not go to `error`.
   */
  async request(action: string, payload: unknown, timeout?: number): Promise<WebSocketResponse> {
    if (!this._componentId) throw new LiveError('NOT_MOUNTED', `Cannot call '${action}': component not mounted`)
    this.fields?.sendDue()
    const response = await this.connection.sendMessageAndWait(
      clientMessages.callAction(this._componentId, action, payload),
      timeout,
    )
    if (!response.success) throw responseError(response, 'Action failed')
    return response
  }

  /**
   * Fire an action without waiting for a response (fire-and-forget).
   * Useful for high-frequency operations like game input where the
   * server doesn't need to send back a result.
   */
  fire(action: string, payload: unknown = this.binding ? undefined : {}): void {
    if (!this._mounted || !this._componentId) return

    this.fields?.sendDue()
    this.connection.sendMessage(clientMessages.callAction(this._componentId, action, payload, false)).catch(() => {})
  }

  // ── State ──

  /**
   * Subscribe to state changes.
   * Callback receives the full new state and the delta (or null for full updates).
   * Returns an unsubscribe function.
   */
  onStateChange(callback: StateChangeCallback<TState>): () => void {
    this.stateListeners.add(callback)
    return () => {
      this.stateListeners.delete(callback)
    }
  }

  /**
   * Register a binary decoder for this component.
   * When the server sends a BINARY_STATE_DELTA frame targeting this component,
   * the decoder converts the raw payload into a delta object which is merged into state.
   * Set it before mounting: what the server sends right after the mount needs it.
   * Returns an unsubscribe function.
   */
  setBinaryDecoder(decoder: (buffer: Uint8Array) => Partial<TState>): () => void {
    this.binaryDecoder = decoder
    this.bindBinaryDecoder()
    return () => {
      if (this.binaryDecoder !== decoder) return
      this.binaryDecoder = null
      this.unregisterBinary?.()
      this.unregisterBinary = null
    }
  }

  /** (Re)liga o decoder ao id atual, que muda a cada reconexão. */
  private bindBinaryDecoder(): void {
    this.unregisterBinary?.()
    this.unregisterBinary = null
    const decoder = this.binaryDecoder
    if (!decoder || !this._componentId) return
    this.unregisterBinary = this.connection.registerBinaryHandler(this._componentId, (payload: Uint8Array) => {
      try {
        const delta = decoder(payload)
        this.update(() => this.apply(delta), delta)
      } catch (e) {
        console.error('Binary decode error:', e)
      }
    })
  }

  /**
   * Subscribe to errors.
   * Returns an unsubscribe function.
   */
  onError(callback: ErrorCallback): () => void {
    this.errorListeners.add(callback)
    return () => {
      this.errorListeners.delete(callback)
    }
  }

  // ── Internal ──

  private changed(): void {
    this.binding?.onChange()
  }

  /** Devolve o texto do erro. */
  private setFailure(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error)
    this.failure = error
    this._error = error === null ? null : message
    this._errorCode = error === null ? null : isLiveError(error) ? error.code : 'UNKNOWN'
    this.changed()
    return message
  }

  /** O servidor mandou o estado inteiro: com um delta, o que ele removeu sobreviveria aqui. */
  private merge(state: object): void {
    if (this.binding?.state) Object.assign(this._state, state)
    else if (this.binding?.replaceState) this._state = state as TState
    // As chaves são as do estado do componente.
    else this._state = { ...this._state, ...state } as TState
  }

  private apply(delta: object, onStale?: () => void): void {
    if (this.binding?.state) applyDeltaInPlace(this._state, delta, onStale)
    else this._state = applyDelta(this._state, delta, onStale)
  }

  /** Uma mudança que o servidor mandou a quem já está montado. */
  private update(change: () => void, delta: Partial<TState> | null): void {
    const previous = this._state
    change()
    this.notifyStateChange(this._state, delta)
    guard(() => this.binding?.onUpdate?.(this._state, previous))
  }

  private resetState(): void {
    if (this.pristine === undefined) {
      this._state = this.options.initialState as TState
      return
    }
    const initial = JSON.parse(this.pristine) as TState
    for (const key of Object.keys(this._state)) if (!(key in initial)) Reflect.deleteProperty(this._state, key)
    Object.assign(this._state, initial)
  }

  /** `false` se o navegador não gravou. */
  private remember(signed: SignedState, large = false): boolean {
    this._signedState = signed
    this.changed()
    return this.saved?.write(signed, large) ?? true
  }

  private handleServerMessage(msg: WebSocketResponse): void {
    this.rooms.receive(msg)
    switch (msg.type) {
      case 'STATE_UPDATE': {
        const update = readStateUpdate(msg)
        if (update) {
          this.sync.arrived()
          this.update(() => this.merge(update.state), null)
          if (update.signedState) this.remember(update.signedState)
          this.signatures.arrived()
        }
        break
      }

      case 'STATE_REHYDRATED': {
        const rehydrated = readStateRehydrated(msg)
        if (rehydrated) {
          this.merge(rehydrated.state)
          if (rehydrated.signedState) this.remember(rehydrated.signedState)
          this.notifyStateChange(this._state, null)
        }
        break
      }

      case 'STATE_SIGNATURE': {
        this.signatures.read(msg, this._signedState, (signed, large) => this.remember(signed, large))
        break
      }

      case 'STATE_DELTA': {
        const delta = readStateDelta(msg)
        if (delta) {
          // Delta do servidor: chaves do estado deste componente.
          this.update(() => this.apply(delta, this.sync.ask), delta as Partial<TState>)
        }
        break
      }

      case 'BROADCAST': {
        // A conexão entrega a todos os componentes da página, inclusive os de outras salas.
        if (msg.room !== undefined && msg.room !== this.options.room) break
        const broadcast = readBroadcast(msg)
        if (broadcast) guard(() => this.binding?.onBroadcast?.(broadcast))
        break
      }

      case 'ERROR': {
        const error = this.setFailure(new LiveError(readErrorCode(msg), readErrorMessage(msg) || 'Unknown error'))
        if (msg.unmounted) {
          // O usuário mudou e perdeu o acesso: some com o que era dele. Volta depois de outro login.
          this.denied = true
          this.cleanup()
          this.fields?.clear()
          this.resetState()
          this.notifyStateChange(this._state, null)
        }
        this.notifyError(error)
        break
      }

      default:
        this.log('Unhandled message type:', msg.type)
    }
  }

  private notifyStateChange(state: TState, delta: Partial<TState> | null): void {
    for (const cb of this.stateListeners) guard(() => cb(state, delta))
  }

  private notifyError(error: string): void {
    for (const cb of this.errorListeners) guard(() => cb(error))
  }

  private cleanup(): void {
    this.sync.arrived()
    if (this.unregisterComponent) {
      this.unregisterComponent()
      this.unregisterComponent = null
    }
    this.unregisterBinary?.()
    this.unregisterBinary = null
    this._componentId = null
    this.boundTo = null
    this._mounted = false
    this._mounting = false
    this.changed()
    this.rooms.manager.setComponentId(null)
  }

  private log(message: string, data?: unknown): void {
    if (this.options.debug) {
      console.log(`[Live:${this.componentName}] ${message}`, data ?? '')
    }
  }
}
