// @fluxstack/live-client - LiveComponentHandle
//
// High-level vanilla JS wrapper for live components.
// Equivalent to Live.use() in @fluxstack/live-react but without React.
//
// Usage:
//   const connection = new LiveConnection({ url: 'ws://...' })
//   const counter = new LiveComponentHandle(connection, 'Counter', { count: 0 })
//   counter.onStateChange((state) => updateUI(state))
//   await counter.mount()
//   await counter.call('increment')

import type { SignedState, WebSocketResponse } from '@fluxstack/live'
import { MOUNT_TIMEOUT_MS, type LiveConnection } from './connection'
import { isLiveError, LiveError, responseError } from './errors'
import {
  clientMessages,
  readErrorMessage,
  readMountResult,
  readRehydrateResult,
  readStateDelta,
  readStateRehydrated,
  readStateUpdate,
  toRecord,
} from './protocol'
import { signatureReader } from './signature'
import { applyDelta, stateSync } from './state'
import { componentRooms, type ComponentRooms } from './component-rooms'
import type { InferRoomEvents, InferRoomPresence, InferRoomState, RoomHandle } from './rooms'

/** Um erro num ouvinte do app não impede os outros, nem vira falha do mount. */
function guard(run: () => void): void {
  try {
    run()
  } catch (error) {
    console.error('[Live] a listener threw:', error)
  }
}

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

type StateChangeCallback<TState> = (state: TState, delta: Partial<TState> | null) => void
type ErrorCallback = (error: string) => void

/**
 * High-level handle for a live component instance.
 * Manages mount lifecycle, state sync, and action calling.
 * Framework-agnostic — works with vanilla JS, Vue, Svelte, etc.
 */
export class LiveComponentHandle<TState extends object = Record<string, unknown>> {
  private connection: LiveConnection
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
  private _error: string | null = null
  private _signedState: SignedState | null = null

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
  /** Foi a conexão que o desmontou: dá para retomar do último estado assinado. */
  private lostConnection = false
  /** `unmount()` pedido, e nenhum `mount()` depois: o que o servidor ainda responder é desfeito. */
  private gaveUp = false
  /** O pedido em andamento, enquanto `_mounting`. */
  private underway: Promise<void> = Promise.resolve()
  private destroyed = false
  private unsubConnection: (() => void) | null = null

  constructor(connection: LiveConnection, componentName: string, options: LiveComponentOptions<TState> = {}) {
    this.connection = connection
    this.componentName = componentName
    this._state = (options.initialState ?? {}) as TState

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
    })
    this.wanted = this.options.autoMount
    if (this.connection.state.connected) this.resume()
    this.unsubConnection = this.connection.onStateChange((connState) => {
      if (connState.connected) {
        this.resume()
      } else if (this._mounted) {
        // O componente do servidor morreu com a conexão.
        this.cleanup()
        this.lostConnection = true
      }
    })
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

  /** Last error message */
  get error(): string | null {
    return this._error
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

  /** Monta, ou retoma depois de uma queda, se for o caso. A falha chega por `onError`. */
  private resume(): void {
    if (!this.wanted || this._mounted || this._mounting) return
    if (this.lostConnection && this._signedState) this.underway = this.rehydrate(this._signedState)
    else this.underway = this.requestMount()
    this.underway.catch(() => {})
  }

  /** Retoma o último estado assinado; se o servidor o recusar, monta do zero. */
  private async rehydrate(signedState: SignedState): Promise<void> {
    this._mounting = true
    const transport = this.connection.getTransport()
    const sameConnection = () => this.connection.state.connected && this.connection.getTransport() === transport
    // `unmount()` desiste deste estado: um `mount()` depois dele começa do zero, sem usar esta resposta.
    const abandoned = () => !this.lostConnection
    try {
      await this.connection.whenAuthSettled()
      if (!abandoned()) {
        if (!sameConnection()) return
        const response = await this.connection.sendMessageAndWait(
          clientMessages.rehydrate(`rehydrate-${this.componentName}`, {
            component: this.componentName,
            signedState,
            room: this.options.room,
            userId: this.options.userId,
            listOps: true,
          }),
          MOUNT_TIMEOUT_MS,
        )
        const result = readRehydrateResult(response)
        if (!result) throw new Error('Rehydrate failed: malformed server response')
        if (!abandoned()) {
          this._error = null
          if (result.initialState) this._state = { ...this._state, ...result.initialState } as TState
          this.bind(result.newComponentId)
          if (result.initialState) this.notifyStateChange(this._state, null)
          return
        }
        this.discard(result.newComponentId)
      }
    } catch (err) {
      if (!abandoned()) {
        // Caiu de novo no meio: a próxima conexão tenta outra vez.
        if (!sameConnection()) return
        // Demorou, não recusou: montar do zero agora perderia o estado. A próxima conexão retoma.
        if (isLiveError(err, 'TIMEOUT')) {
          this._error = err.message
          this.notifyError(err.message)
          return
        }
        this.log('Rehydrate refused, mounting from scratch', err)
        // Sem permissão agora não quer dizer estado inválido: vale depois de um novo login.
        if (!isLiveError(err, 'AUTH_DENIED')) this.lostConnection = false
      }
    } finally {
      this._mounting = false
    }
    if (!this.unwanted) await this.requestMount()
  }

  private get unwanted(): boolean {
    return this.destroyed || this.gaveUp
  }

  /** O app desistiu enquanto o servidor montava: desfaz lá, senão o componente ficaria órfão. */
  private discard(componentId: string): void {
    this.connection.sendMessage(clientMessages.unmount(componentId)).catch(() => {})
  }

  /** Liga o handle a um componente do servidor. */
  private bind(componentId: string): void {
    this._componentId = componentId
    this._mounted = true
    this.sync.arrived()
    this.signatures.arrived()
    this.wanted = true
    this.lostConnection = false
    this.bindBinaryDecoder()
    this.rooms.manager.setComponentId(componentId)
    this.unregisterComponent = this.connection.registerComponent(componentId, (msg) => this.handleServerMessage(msg))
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
    if (!this._mounting) this.underway = this.requestMount()
    return this.underway
  }

  private async requestMount(): Promise<void> {
    if (this._mounted || this._mounting) return
    if (!this.connection.state.connected) {
      throw new Error('Cannot mount: not connected')
    }

    this._mounting = true
    this._error = null
    this.log('Mounting...')

    try {
      await this.connection.whenAuthSettled()
      if (this.unwanted) {
        this._mounting = false
        return
      }
      const response = await this.connection.sendMessageAndWait(
        clientMessages.mount(`mount-${this.componentName}`, {
          component: this.componentName,
          props: toRecord(this.options.initialState),
          room: this.options.room,
          userId: this.options.userId,
          listOps: true,
        }),
        MOUNT_TIMEOUT_MS,
      )

      if (!response.success) {
        throw new Error(response.error || 'Mount failed')
      }

      const result = readMountResult(response)
      if (!result) throw new Error('Mount failed: malformed server response')
      this._mounting = false
      if (this.unwanted) return this.discard(result.componentId)

      // Merge initial state from server (as chaves são do estado do componente)
      if (result.initialState) this._state = { ...this._state, ...result.initialState } as TState
      if (result.signedState) this._signedState = result.signedState

      // Register for component messages (state updates, deltas, errors)
      this.bind(result.componentId)

      this.log('Mounted', { componentId: this._componentId })
      this.notifyStateChange(this._state, null)
    } catch (err) {
      this._mounting = false
      if (this.unwanted) return
      const errorMsg = err instanceof Error ? err.message : String(err)
      this._error = errorMsg
      this.notifyError(errorMsg)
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
    this.lostConnection = false
    if (!this._mounted || !this._componentId) return

    this.log('Unmounting...')
    const componentId = this._componentId
    // Antes do envio: um mount() chamado sem esperar por este ainda o veria montado.
    this.cleanup()

    try {
      await this.connection.sendMessage(clientMessages.unmount(componentId))
    } catch {
      // Ignore unmount errors (connection may already be closed)
    }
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

    const response = await this.connection.sendMessageAndWait(
      clientMessages.callAction(this._componentId, action, payload),
    )

    if (!response.success) {
      const errorMsg = response.error || `Action '${action}' failed`
      this._error = errorMsg
      this.notifyError(errorMsg)
      throw responseError(response, errorMsg)
    }

    // O retorno da action é definido pelo componente do servidor; o chamador escolhe R.
    return response.result as R
  }

  /**
   * Fire an action without waiting for a response (fire-and-forget).
   * Useful for high-frequency operations like game input where the
   * server doesn't need to send back a result.
   */
  fire(action: string, payload: unknown = {}): void {
    if (!this._mounted || !this._componentId) return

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
        this._state = applyDelta(this._state, delta)
        this.notifyStateChange(this._state, delta)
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

  private handleServerMessage(msg: WebSocketResponse): void {
    this.rooms.receive(msg)
    switch (msg.type) {
      case 'STATE_UPDATE': {
        const update = readStateUpdate(msg)
        if (update) {
          this.sync.arrived()
          // Estado inteiro, não delta: com merge, o que o servidor removeu sobreviveria aqui.
          this._state = { ...this._state, ...update.state } as TState
          if (update.signedState) this._signedState = update.signedState
          this.signatures.arrived()
          this.notifyStateChange(this._state, null)
        }
        break
      }

      case 'STATE_REHYDRATED': {
        const rehydrated = readStateRehydrated(msg)
        if (rehydrated) {
          this._state = { ...this._state, ...rehydrated.state } as TState
          if (rehydrated.signedState) this._signedState = rehydrated.signedState
          this.notifyStateChange(this._state, null)
        }
        break
      }

      case 'STATE_SIGNATURE': {
        this.signatures.read(msg, this._signedState, (signed) => {
          this._signedState = signed
          return true
        })
        break
      }

      case 'STATE_DELTA': {
        const delta = readStateDelta(msg)
        if (delta) {
          this._state = applyDelta(this._state, delta, this.sync.ask)
          // Delta do servidor: chaves do estado deste componente.
          this.notifyStateChange(this._state, delta as Partial<TState>)
        }
        break
      }

      case 'ERROR': {
        const error = readErrorMessage(msg) || 'Unknown error'
        this._error = error
        if (msg.unmounted) {
          // O usuário mudou e perdeu o acesso: some com o que era dele. Volta depois de outro login.
          this.cleanup()
          this.lostConnection = true
          this._state = this.options.initialState as TState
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
    this._mounted = false
    this._mounting = false
    this.rooms.manager.setComponentId(null)
  }

  private log(message: string, data?: unknown): void {
    if (this.options.debug) {
      console.log(`[Live:${this.componentName}] ${message}`, data ?? '')
    }
  }
}
