// @fluxstack/live - Component State Manager
//
// Handles reactive state proxy, setState, sendBinaryDelta, direct accessors.
// Extracted from LiveComponent for single-responsibility.

import type { GenericWebSocket } from '../../transport/types'
import type { ComponentState } from '../../protocol/messages'
import {
  assignOwned,
  computeDeepDiff,
  computeRemovals,
  isPlainObject,
  isSameValue,
  registerCopy,
  toOwned,
} from '../../utils/deepDiff'
import { SentLists } from '../../utils/listSync'
import { sendBinaryImmediate } from '../../transport/WsSendBatcher'
import { liveWarn } from '../../debug/LiveLogger'
import { errorMessage } from '../../utils/errors'
import { logError } from '../../debug/log'

/** Per-class cache for forbidden property names in createDirectStateAccessors */
const _forbiddenSetCache = new WeakMap<Function, Set<string>>()

/** True for plain objects and arrays (the structures we recursively proxy). */
function isPlainObjectOrArray(v: unknown): v is object {
  if (v === null || typeof v !== 'object') return false
  if (Array.isArray(v)) return true
  return Object.getPrototypeOf(v) === Object.prototype
}

export interface StateManagerOptions<TState> {
  componentId: string
  initialState: TState
  ws: GenericWebSocket
  emitFn: (type: string, payload: unknown) => void
  onStateChangeFn: (changes: Partial<TState>) => void
  /** Chamado depois de cada delta enviado (JSON ou binário). Usado pela renovação do signedState. */
  onDeltaFn?: (() => void) | undefined
  deepDiff?: boolean | undefined
  deepDiffDepth?: number | undefined
  recursiveProxy?: boolean | undefined
}

export class ComponentStateManager<TState = ComponentState> {
  private _state: TState
  private _proxyState: TState
  private _inStateChange = false
  private _idBytes: Uint8Array | null = null
  private _deepDiff: boolean
  private _deepDiffDepth: number
  private _recursiveProxy: boolean
  /** Caches child proxies per nested object so identity is preserved. */
  private _childProxies = new WeakMap<object, object>()
  /** Só existe para componente montado pelo registry: é ele quem sabe o que os clientes entendem. */
  private _sentLists: SentLists | null = null

  private componentId: string
  private ws: GenericWebSocket
  private emitFn: (type: string, payload: unknown) => void
  private onStateChangeFn: (changes: Partial<TState>) => void
  private onDeltaFn?: (() => void) | undefined

  constructor(opts: StateManagerOptions<TState>) {
    this.componentId = opts.componentId
    this.ws = opts.ws
    this.emitFn = opts.emitFn
    this.onStateChangeFn = opts.onStateChangeFn
    this.onDeltaFn = opts.onDeltaFn
    this._deepDiff = opts.deepDiff ?? true
    this._deepDiffDepth = opts.deepDiffDepth ?? 3
    this._recursiveProxy = opts.recursiveProxy ?? false
    // O estado inicial inclui `static defaultState`, que é de todas as instâncias.
    this._state = this._deepDiff ? structuredClone(opts.initialState) : this.copyFields(opts.initialState)
    this._proxyState = this.createStateProxy(this._state)
  }

  /** Copia campo a campo: no topo, um campo `undefined` continua existindo. */
  private copyFields(state: TState): TState {
    const copy = { ...state } as Record<string, unknown>
    for (const key of Object.keys(copy)) copy[key] = toOwned(undefined, copy[key])
    return copy as TState
  }

  get rawState(): TState {
    return this._state
  }

  /**
   * Visão do state como dicionário. TState é genérico (pode ser uma interface
   * sem index signature), mas em runtime é sempre um objeto plano — é assim
   * que o proxy e o diff o enxergam.
   */
  private get bag(): Record<PropertyKey, unknown> {
    return this._state as Record<PropertyKey, unknown>
  }
  get proxyState(): TState {
    return this._proxyState
  }

  /** Guard flag — prevents infinite recursion in onStateChange */
  get inStateChange(): boolean {
    return this._inStateChange
  }

  private createStateProxy(state: TState): TState {
    const self = this
    return new Proxy(state as Record<PropertyKey, unknown>, {
      set(target, prop, value) {
        const oldValue = target[prop]
        if (!isSameValue(oldValue, value)) {
          const owned: unknown = toOwned(oldValue, value)
          target[prop] = owned
          const changes = { [prop]: owned } as Partial<TState>
          // Objeto inteiro trocado: o cliente aplica o delta com merge profundo,
          // então mandar o objeto novo cru deixaria chaves antigas vivas lá.
          // Com deepDiff, emite o diff (remoções viram null), como o setState.
          if (
            self._deepDiff &&
            typeof prop === 'string' &&
            isPlainObjectOrArray(oldValue) &&
            isPlainObjectOrArray(owned) &&
            !Array.isArray(oldValue) &&
            !Array.isArray(owned)
          ) {
            const diff = computeDeepDiff({ [prop]: oldValue }, { [prop]: owned }, 0, self._deepDiffDepth)
            if (diff === null) return true // igual em valor: nada a sincronizar
            self.emitDelta(diff as Partial<TState>)
          } else {
            // `undefined` some no JSON e o navegador ficaria com o valor antigo: lá, campo vazio é `null`.
            self.emitDelta(owned === undefined ? { [prop]: null } : changes)
          }
          if (!self._inStateChange) {
            self._inStateChange = true
            try {
              self.onStateChangeFn(changes)
            } catch (err) {
              logError(`[${self.componentId}] onStateChange error:`, errorMessage(err))
            } finally {
              self._inStateChange = false
            }
          }
        }
        return true
      },
      get(target, prop) {
        const value = target[prop]
        // Recursive proxy (opt-in): wrap nested plain objects so a mutation like
        // `state.nested.x = y` is detected and synced. Shallow proxy (default)
        // would drop it silently. Identity is preserved via the child cache.
        if (self._recursiveProxy && isPlainObjectOrArray(value)) {
          return self.wrapChild(value, prop as string)
        }
        return value
      },
    }) as TState
  }

  /**
   * Wrap a nested object/array so writes re-emit through setState under the
   * top-level `rootKey`, reusing the deep-diff pipeline. Cached per target to
   * keep reference identity (`state.x === state.x`).
   *
   * Writes do NOT mutate the live object directly — they build a clone of the
   * root value with the change applied and hand it to setState. That way the
   * deep diff compares the clone against the still-old internal state and emits
   * the minimal delta (mutating in place would make both sides equal → no delta).
   */
  private wrapChild(obj: object, rootKey: string): object {
    const cached = this._childProxies.get(obj)
    if (cached) return cached
    const self = this
    /** Emit a delta for the nested mutation: snapshot the root, run the mutation,
     *  diff before/after, and emit only the changed sub-tree under rootKey. */
    const withDelta = (mutate: () => void) => {
      const before = toOwned(undefined, self.bag[rootKey])
      mutate()
      const after = self.bag[rootKey]
      const subDiff = self._deepDiff
        ? computeDeepDiff({ [rootKey]: before }, { [rootKey]: after }, 0, self._deepDiffDepth)
        : { [rootKey]: after }
      if (subDiff === null) return
      self.emitDelta(subDiff)
      if (!self._inStateChange) {
        self._inStateChange = true
        try {
          self.onStateChangeFn(subDiff as Partial<TState>)
        } catch (err) {
          logError(`[${self.componentId}] onStateChange error:`, errorMessage(err))
        } finally {
          self._inStateChange = false
        }
      }
    }
    const proxy = new Proxy(obj as Record<PropertyKey, unknown>, {
      get(target, prop) {
        const value = target[prop]
        if (isPlainObjectOrArray(value)) return self.wrapChild(value, rootKey)
        return value
      },
      set(target, prop, value) {
        if (target[prop] === value) return true
        withDelta(() => {
          if (value === undefined && !Array.isArray(target)) delete target[prop]
          else target[prop] = toOwned(undefined, value)
        })
        return true
      },
      deleteProperty(target, prop) {
        if (!(prop in target)) return true
        withDelta(() => {
          delete target[prop]
        })
        return true
      },
    })
    this._childProxies.set(obj, proxy)
    registerCopy(proxy, obj)
    return proxy
  }

  /**
   * Liga o envio de listas como operações. `allowed` diz, a cada envio, se todos os que recebem
   * este componente as entendem; enquanto não, as listas vão inteiras, como antes.
   */
  trackLists(allowed: () => boolean): void {
    this._sentLists = new SentLists(allowed)
  }

  /** O navegador gravou este campo: o que ele tem não é mais o que foi enviado daqui. */
  forgetSentList(key: string): void {
    // O nome vem do navegador, também numa escrita recusada: só um campo do estado é guardado.
    if (Object.hasOwn(this._state as object, key)) this._sentLists?.forget(key)
  }

  /** O estado foi enviado por fora daqui (`emit` do próprio componente): nenhuma lista guardada vale. */
  forgetSentLists(): void {
    this._sentLists?.forgetAll()
  }

  /** O estado inteiro acabou de ser enviado a alguém: confere se as listas enviadas ainda valem. */
  checkSentLists(): void {
    this._sentLists?.check(this._state as Record<string, unknown>)
  }

  /** Emite STATE_DELTA e avisa quem acompanha mudanças (renovação do signedState). */
  private emitDelta(delta: unknown): void {
    const wire = this.withListDeltas(delta)
    this.emitFn('STATE_DELTA', this._sentLists?.payload(wire) ?? { delta: wire })
    this.notifyDelta()
  }

  /** Só as listas do topo do estado: as de dentro de um objeto continuam indo inteiras. */
  private withListDeltas(delta: unknown): unknown {
    const lists = this._sentLists
    if (!lists || delta === null || typeof delta !== 'object') return delta
    const active = lists.active
    let wire: Record<string, unknown> | null = null
    for (const [key, value] of Object.entries(delta)) {
      // O campo deixou de ser lista (`null`, um objeto), ou a lista vai inteira a quem não entende
      // operações: o que estava guardado não é mais o que o navegador tem.
      if (!active || !Array.isArray(value)) {
        lists.dropBase(key)
        continue
      }
      wire ??= { ...delta }
      wire[key] = lists.wrap(key, value)
    }
    return wire ?? delta
  }

  private notifyDelta(): void {
    if (!this.onDeltaFn) return
    try {
      this.onDeltaFn()
    } catch (err) {
      logError(`[${this.componentId}] onDelta hook error:`, errorMessage(err))
    }
  }

  setState(updates: Partial<TState> | ((prev: TState) => Partial<TState>)): void {
    const newUpdates = typeof updates === 'function' ? updates(this._state) : updates

    let actualChanges: Partial<TState>
    let hasChanges: boolean

    if (this._deepDiff) {
      // Dev warning: detect shared references between patch and current state.
      // A plain object in the patch that is === to the current state value will
      // cause deepDiff to short-circuit and silently drop the update — a common
      // footgun when doing shallow clones of room state (issue #19).
      if (process.env.NODE_ENV !== 'production') {
        const patch = newUpdates as Record<string, unknown>
        for (const key of Object.keys(patch)) {
          const patchVal = patch[key]
          const stateVal = this.bag[key]
          if (
            patchVal !== null &&
            typeof patchVal === 'object' &&
            !Array.isArray(patchVal) &&
            Object.getPrototypeOf(patchVal) === Object.prototype &&
            patchVal === stateVal
          ) {
            liveWarn(
              'state',
              this.componentId,
              `[${this.componentId}] setState: patch key "${key}" is the same reference as current state. ` +
                `Nested updates will be silently dropped by deepDiff. ` +
                `Use a shallow clone ({ ...this.state.${key}, ... }) or deep clone to avoid this. (issue #19)`,
            )
          }
        }
      }

      // Deep diff: recursively compare plain objects, reference-compare everything else
      const diff = computeDeepDiff(
        this._state as Record<string, unknown>,
        newUpdates as Record<string, unknown>,
        0,
        this._deepDiffDepth,
      )
      if (diff === null) return
      actualChanges = diff as Partial<TState>
      hasChanges = true
    } else {
      // Shallow diff: reference equality (original behavior)
      const patch = newUpdates as Record<string, unknown>
      const changes: Record<string, unknown> = {}
      hasChanges = false
      for (const key of Object.keys(patch)) {
        if (!isSameValue(this.bag[key], patch[key])) {
          changes[key] = patch[key]
          hasChanges = true
        }
      }
      actualChanges = changes as Partial<TState>
    }

    if (!hasChanges) return

    // Apply changes to internal state (o delta aponta para as cópias, não para o objeto recebido)
    actualChanges = this.ownChanges(actualChanges)
    if (this._deepDiff) {
      assignOwned(this.bag, actualChanges)
    } else {
      Object.assign(this._state as object, actualChanges)
    }

    this.emitDelta(actualChanges)
    if (!this._inStateChange) {
      this._inStateChange = true
      try {
        this.onStateChangeFn(actualChanges)
      } catch (err) {
        logError(`[${this.componentId}] onStateChange error:`, errorMessage(err))
      } finally {
        this._inStateChange = false
      }
    }
  }

  private ownChanges(changes: Partial<TState>): Partial<TState> {
    const owned: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(changes)) owned[key] = toOwned(this.bag[key], value)
    return owned as Partial<TState>
  }

  /** Chaves que existem dentro dos campos atuais e não em `changes`, com `null`. `null` se nenhuma saiu. */
  private removedKeys(changes: Partial<TState>): Record<string, unknown> | null {
    let removals: Record<string, unknown> | null = null
    for (const [key, next] of Object.entries(changes)) {
      const prev = this.bag[key]
      const removed = isPlainObject(prev) && isPlainObject(next) ? computeRemovals(prev, next) : null
      if (!removed) continue
      removals ??= {}
      removals[key] = removed
    }
    return removals
  }

  sendBinaryDelta(delta: Partial<TState>, encoder: (delta: Partial<TState>) => Uint8Array): void {
    const incoming = delta as Record<string, unknown>
    const changes: Record<string, unknown> = {}
    let hasChanges = false
    for (const key of Object.keys(incoming)) {
      if (!isSameValue(this.bag[key], incoming[key])) {
        changes[key] = incoming[key]
        hasChanges = true
      }
    }

    if (!hasChanges) return

    const actualChanges = this.ownChanges(changes as Partial<TState>)
    // Antes de gravar: se o encoder lançar, servidor e navegador continuam iguais.
    const payload = encoder(actualChanges)
    const removals = this.removedKeys(actualChanges)
    Object.assign(this.bag, actualChanges)
    // Uma troca em JSON destes campos ainda na fila sai antes do quadro binário: não pode virar base.
    for (const key of Object.keys(actualChanges)) this._sentLists?.forget(key)

    if (!this._idBytes) {
      this._idBytes = new TextEncoder().encode(this.componentId)
      // Fixes #7 H1: the binary frame length prefix is a u8, so any id
      // longer than 255 bytes would silently wrap and corrupt the wire
      // (the client would read `idBytes.length & 0xff` bytes of id and
      // treat the rest as payload). Framework-generated ids are ~41 bytes,
      // so this is only reachable via custom ids — we fail loud instead.
      if (this._idBytes.length > 255) {
        this._idBytes = null
        throw new Error(
          `[ComponentStateManager] componentId is ${new TextEncoder().encode(this.componentId).length} bytes after UTF-8 encoding, ` +
            `which exceeds the 255-byte limit of the binary frame length prefix. ` +
            `Use a shorter id (framework-generated ids are ~41 bytes).`,
        )
      }
    }
    const idBytes = this._idBytes
    const frame = new Uint8Array(1 + 1 + idBytes.length + payload.length)
    frame[0] = 0x01 // BINARY_STATE_DELTA
    frame[1] = idBytes.length
    frame.set(idBytes, 2)
    frame.set(payload, 2 + idBytes.length)

    // O navegador mescla o que o decoder devolve: as chaves que saíram vão antes, num delta JSON.
    if (removals) this.emitFn('STATE_DELTA', { delta: removals })
    // Os deltas JSON na fila saem antes: atrasados, desfariam este no navegador.
    sendBinaryImmediate(this.ws, frame)
    this.notifyDelta()
  }

  setValue<K extends keyof TState>(payload: { key: K; value: TState[K] }): { success: true; key: K; value: TState[K] } {
    const { key, value } = payload
    const update: Partial<TState> = {}
    update[key] = value
    this.setState(update)
    return { success: true, key, value }
  }

  getSerializableState(): TState {
    return this._proxyState
  }

  /**
   * Create getters/setters for each state property directly on `target`.
   * This allows `this.count` instead of `this.state.count` in subclasses.
   *
   * Só para as chaves de `defaultState`: o estado inicial inclui props do
   * navegador, e um atalho criado a partir delas encobriria membros do
   * componente (`$auth`, `onAction`, `destroy`) ou preencheria campos do servidor.
   */
  applyDirectAccessors(target: object, constructorFn: Function): void {
    let forbidden = _forbiddenSetCache.get(constructorFn)
    if (!forbidden) {
      const inherited: string[] = []
      for (let proto: unknown = Object.getPrototypeOf(target); proto; proto = Object.getPrototypeOf(proto)) {
        inherited.push(...Object.getOwnPropertyNames(proto))
      }
      forbidden = new Set([
        ...Object.keys(target),
        ...inherited,
        'state',
        '_state',
        'ws',
        'id',
        'room',
        'userId',
        'broadcastToRoom',
        '$private',
        '_privateState',
        '$room',
        '$rooms',
        'roomType',
        'roomHandles',
        'joinedRooms',
        'roomEventUnsubscribers',
        // Internal manager fields
        '_stateManager',
        '_roomProxyManager',
        '_actionSecurity',
        '_messaging',
      ])
      _forbiddenSetCache.set(constructorFn, forbidden)
    }

    const { defaultState } = constructorFn as Function & { defaultState?: object }
    for (const key of Object.keys(defaultState ?? {})) {
      if (!forbidden.has(key)) {
        Object.defineProperty(target, key, {
          // Com `recursiveProxy`, quem percebe a mudança de dentro é o proxy que `this.state` devolve.
          get: this._recursiveProxy ? () => (this._proxyState as Record<string, unknown>)[key] : () => this.bag[key],
          set: (value: unknown) => {
            ;(this._proxyState as Record<string, unknown>)[key] = value
          },
          enumerable: true,
          configurable: true,
        })
      }
    }
  }

  /** Release cached resources */
  cleanup(): void {
    this._idBytes = null
  }
}
