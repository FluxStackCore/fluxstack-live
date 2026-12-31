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
  readStateSignature,
  readStateUpdate,
  toRecord,
} from './protocol'

// ===== Deep Merge (always-on, retrocompatible) =====

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

/**
 * Apply a STATE_DELTA coming from the server (component state).
 *
 * Semantics (matches core's `deepAssign`, fixes #6):
 * - Top-level `null` is a real value (set to null).
 * - Nested `null` is the deletion sentinel from `computeDeepDiff`.
 * - `undefined` is skipped — it never crosses the wire.
 */
function deepMerge<T extends object>(target: T, source: object, seen?: Set<object>): T {
  // Deltas do servidor trazem chaves do próprio estado: o resultado mantém o tipo do alvo.
  return deepMergeImpl(toRecord(target), toRecord(source), 0, seen) as T
}

function deepMergeImpl(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  depth: number,
  seen?: Set<object>,
): Record<string, unknown> {
  if (!seen) seen = new Set()
  if (seen.has(source)) return target
  seen.add(source)

  const result: Record<string, unknown> = { ...target }
  for (const key of Object.keys(source)) {
    const newVal = source[key]
    if (newVal === undefined) continue
    if (newVal === null) {
      if (depth === 0) {
        result[key] = null
      } else {
        delete result[key]
      }
      continue
    }
    const oldVal = result[key]
    if (isPlainObject(oldVal) && isPlainObject(newVal)) {
      result[key] = deepMergeImpl(oldVal, newVal, depth + 1, seen)
    } else {
      result[key] = newVal
    }
  }
  return result
}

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
  private unregisterComponent: (() => void) | null = null
  private binaryDecoder: ((buffer: Uint8Array) => Partial<TState>) | null = null
  private unregisterBinary: (() => void) | null = null
  /** Deve estar montado sempre que houver conexão. */
  private wanted: boolean
  /** Foi a conexão que o desmontou: dá para retomar do último estado assinado. */
  private lostConnection = false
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
    const work = this.lostConnection && this._signedState ? this.rehydrate(this._signedState) : this.mount()
    work.catch(() => {})
  }

  /** Retoma o último estado assinado; se o servidor o recusar, monta do zero. */
  private async rehydrate(signedState: SignedState): Promise<void> {
    this._mounting = true
    const transport = this.connection.getTransport()
    const sameConnection = () => this.connection.state.connected && this.connection.getTransport() === transport
    try {
      await this.connection.whenAuthSettled()
      if (!sameConnection() || this.destroyed) return
      const response = await this.connection.sendMessageAndWait(
        clientMessages.rehydrate(`rehydrate-${this.componentName}`, {
          component: this.componentName,
          signedState,
          room: this.options.room,
          userId: this.options.userId,
        }),
        MOUNT_TIMEOUT_MS,
      )
      const result = readRehydrateResult(response)
      if (!result) throw new Error('Rehydrate failed: malformed server response')
      if (this.abandon(result.newComponentId)) return
      this._error = null
      if (result.initialState) this._state = { ...this._state, ...result.initialState } as TState
      this.bind(result.newComponentId)
      if (result.initialState) this.notifyStateChange(this._state, null)
      return
    } catch (err) {
      // Caiu de novo no meio: a próxima conexão tenta outra vez.
      if (!sameConnection() || this.destroyed) return
      // Demorou, não recusou: montar do zero agora perderia o estado. A próxima conexão retoma.
      if (isLiveError(err, 'TIMEOUT')) {
        this._error = err.message
        this.notifyError(err.message)
        return
      }
      this.log('Rehydrate refused, mounting from scratch', err)
      // Sem permissão agora não quer dizer estado inválido: vale depois de um novo login.
      if (!isLiveError(err, 'AUTH_DENIED')) this.lostConnection = false
    } finally {
      this._mounting = false
    }
    await this.mount()
  }

  /** Destruído enquanto o servidor montava: desfaz lá, senão o componente ficaria órfão. */
  private abandon(componentId: string): boolean {
    if (!this.destroyed) return false
    this.connection.sendMessage(clientMessages.unmount(componentId)).catch(() => {})
    return true
  }

  /** Liga o handle a um componente do servidor. */
  private bind(componentId: string): void {
    this._componentId = componentId
    this._mounted = true
    this.wanted = true
    this.lostConnection = false
    this.bindBinaryDecoder()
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

  /** Mount the component on the server */
  async mount(): Promise<void> {
    if (this._mounted || this._mounting) return
    if (!this.connection.state.connected) {
      throw new Error('Cannot mount: not connected')
    }

    this._mounting = true
    this._error = null
    this.log('Mounting...')

    try {
      await this.connection.whenAuthSettled()
      if (this.destroyed) {
        this._mounting = false
        return
      }
      const response = await this.connection.sendMessageAndWait(
        clientMessages.mount(`mount-${this.componentName}`, {
          component: this.componentName,
          props: toRecord(this.options.initialState),
          room: this.options.room,
          userId: this.options.userId,
        }),
        MOUNT_TIMEOUT_MS,
      )

      if (!response.success) {
        throw new Error(response.error || 'Mount failed')
      }

      const result = readMountResult(response)
      if (!result) throw new Error('Mount failed: malformed server response')
      this._mounting = false
      if (this.abandon(result.componentId)) return

      // Merge initial state from server (as chaves são do estado do componente)
      if (result.initialState) this._state = { ...this._state, ...result.initialState } as TState
      if (result.signedState) this._signedState = result.signedState

      // Register for component messages (state updates, deltas, errors)
      this.bind(result.componentId)

      this.log('Mounted', { componentId: this._componentId })
      this.notifyStateChange(this._state, null)
    } catch (err) {
      this._mounting = false
      const errorMsg = err instanceof Error ? err.message : String(err)
      this._error = errorMsg
      this.notifyError(errorMsg)
      throw err
    }
  }

  /** Unmount the component from the server */
  async unmount(): Promise<void> {
    this.wanted = false
    this.lostConnection = false
    if (!this._mounted || !this._componentId) return

    this.log('Unmounting...')

    try {
      await this.connection.sendMessage(clientMessages.unmount(this._componentId))
    } catch {
      // Ignore unmount errors (connection may already be closed)
    }

    this.cleanup()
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
   * Returns an unsubscribe function.
   */
  setBinaryDecoder(decoder: (buffer: Uint8Array) => Partial<TState>): () => void {
    if (!this._componentId) {
      throw new Error('Component must be mounted before setting binary decoder')
    }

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
        this._state = deepMerge(this._state, delta)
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
    switch (msg.type) {
      case 'STATE_UPDATE': {
        const update = readStateUpdate(msg)
        if (update) {
          // Estado inteiro, não delta: com merge, o que o servidor removeu sobreviveria aqui.
          this._state = { ...this._state, ...update.state } as TState
          if (update.signedState) this._signedState = update.signedState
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
        const signed = readStateSignature(msg)
        if (signed) this._signedState = signed
        break
      }

      case 'STATE_DELTA': {
        const delta = readStateDelta(msg)
        if (delta) {
          this._state = deepMerge(this._state, delta)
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
    if (this.unregisterComponent) {
      this.unregisterComponent()
      this.unregisterComponent = null
    }
    this.unregisterBinary?.()
    this.unregisterBinary = null
    this._componentId = null
    this._mounted = false
    this._mounting = false
  }

  private log(message: string, data?: unknown): void {
    if (this.options.debug) {
      console.log(`[Live:${this.componentName}] ${message}`, data ?? '')
    }
  }
}
