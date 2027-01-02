'use client'
// @fluxstack/live/react - useLiveComponent Hook
//
// Proxy-based state access for Live Components.
// Access server state as if they were local variables (Livewire-style).
//
// Usage:
//   const clock = useLiveComponent('LiveClock', { currentTime: '', format: '24h' })
//   console.log(clock.currentTime)  // "14:30:25"
//   clock.format = '12h'            // auto-syncs to server
//   await clock.setTimeFormat({ format: '24h' })  // call action

import { type RefObject, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLiveComponents } from '../LiveComponentsProvider'
import {
  type HandleConnection,
  LiveComponentHandle,
  LiveError,
  PendingFields,
  type RoomManager,
  type RoomProxy,
  clearPersistedState,
  getRehydratableState,
  persistState,
  persistenceKey,
} from '@fluxstack/live/client'
import type { ActionCallArgs, ActionCallResult, AnyLiveErrorCode, WebSocketResponse } from '@fluxstack/live'
import { computeStatus, isReady, notReadyError } from './readiness'

// ===== Types =====

export interface FieldOptions {
  syncOn?: 'change' | 'blur' | 'manual'
  debounce?: number
  /** Transforma o valor digitado antes de sincronizar (sintaxe de método: aceita `(v: string) => ...`). */
  transform?(value: unknown): unknown
}

/** Valor aceito pelo `value` de `<input>`, `<textarea>` e `<select>`. */
export type FieldInputValue = string | number | readonly string[]

/** Evento mínimo lido por `$field().onChange` (compatível com `ChangeEvent` do React). */
export interface FieldChangeEvent {
  target: { value: string; type?: string; checked?: boolean }
}

export interface FieldBinding {
  value: FieldInputValue
  onChange: (e: FieldChangeEvent) => void
  onBlur: () => void
  name: string
}

/** Evento de broadcast entregue a `$onBroadcast`. */
export interface LiveBroadcastEvent {
  type: string
  data: unknown
}

/** Estado padrão de sala quando o componente não declara um. */
type DefaultRoomState = Record<string, unknown>
/** Mapa de eventos padrão (nome → payload). */
type DefaultEventMap = Record<string, unknown>

export interface LiveComponentProxy<
  TState extends object,
  TRoomState = DefaultRoomState,
  TRoomEvents extends object = DefaultEventMap,
> {
  readonly $state: TState
  readonly $connected: boolean
  /**
   * `true` when the component has finished its server-side mount handshake
   * and is safe to call actions on: `$status === 'synced'`, or `'error'` after a refused
   * action or field, which leaves the component mounted.
   *
   * Prefer `$ready` over `$connected` as an action gate: `$connected` only
   * reflects the underlying WebSocket and may be `true` during the brief
   * window before the component is mounted on the server — actions fired
   * in that window will reject with "Component not yet mounted" (#35).
   */
  readonly $ready: boolean
  readonly $loading: boolean
  readonly $error: string | null
  /** Código do erro em `$error` (ex.: `'AUTH_DENIED'`). Decida por ele, não pelo texto. */
  readonly $errorCode: AnyLiveErrorCode | null
  readonly $status: 'synced' | 'disconnected' | 'connecting' | 'reconnecting' | 'loading' | 'mounting' | 'error'
  readonly $componentId: string | null
  /** Há campo alterado que o servidor ainda não aceitou. */
  readonly $dirty: boolean
  readonly $authenticated: boolean
  readonly $auth: { authenticated: boolean; session: Record<string, unknown> | null }

  $call: (action: string, payload?: unknown) => Promise<void>
  /**
   * Chama a action e devolve a RESPOSTA inteira do servidor (o valor está em `result`).
   * Como nas outras formas de chamar, a recusa rejeita com `LiveError`. Passe `R` para estreitar.
   */
  $callAndWait: <R = WebSocketResponse>(action: string, payload?: unknown, timeout?: number) => Promise<R>
  $fire: (action: string, payload?: unknown) => void
  /** Monta (com `autoMount: false`, depois de `$unmount()` ou para tentar de novo após uma falha). */
  $mount: () => Promise<void>
  /** Desmonta e fica desmontado, também depois de uma reconexão, até `$mount()`. */
  $unmount: () => Promise<void>
  $refresh: () => Promise<void>
  $set: <K extends keyof TState>(key: K, value: TState[K]) => Promise<void>
  $field: <K extends keyof TState>(key: K, options?: FieldOptions) => FieldBinding
  /** Envia já os campos pendentes. Rejeita se o servidor recusar algum ou se não houver componente montado. */
  $sync: () => Promise<void>
  $onBroadcast: (handler: (event: LiveBroadcastEvent) => void) => void
  $updateLocal: (updates: Partial<TState>) => void
  readonly $room: RoomProxy<TRoomState, TRoomEvents>
  readonly $rooms: string[]
}

type BroadcastEvent<T extends object> = {
  [K in keyof T]: { type: K; data: T[K] }
}[keyof T]

export interface LiveComponentProxyWithBroadcasts<
  TState extends object,
  TBroadcasts extends object = DefaultEventMap,
  TRoomState = DefaultRoomState,
  TRoomEvents extends object = DefaultEventMap,
> extends Omit<LiveComponentProxy<TState, TRoomState, TRoomEvents>, '$onBroadcast'> {
  $onBroadcast: <T extends TBroadcasts = TBroadcasts>(handler: (event: BroadcastEvent<T>) => void) => void
}

/** Resposta de uma action aceita (a recusa rejeita), com o `result` já tipado. */
export type LiveActionResponse<R> = Omit<WebSocketResponse, 'result' | 'success' | 'error'> & {
  success: true
  result?: R
}

type ByNameKeys = '$call' | '$callAndWait' | '$fire'

/**
 * Chamadas pelo nome. Com as actions conhecidas (`Live.use(Classe)`), nome,
 * payload e retorno são os da action; sem elas, o nome é uma string livre.
 */
export type LiveCallsByName<TActions> = [keyof TActions] extends [never]
  ? Pick<LiveComponentProxy<object>, ByNameKeys>
  : {
      $call: <K extends keyof TActions & string>(action: K, ...args: ActionCallArgs<TActions, K>) => Promise<void>
      /** Devolve a RESPOSTA do servidor; o valor da action está em `result`. */
      $callAndWait: <K extends keyof TActions & string>(
        action: K,
        ...args: ActionCallArgs<TActions, K> extends []
          ? [payload?: undefined, timeout?: number]
          : [...ActionCallArgs<TActions, K>, timeout?: number]
      ) => Promise<LiveActionResponse<ActionCallResult<TActions, K>>>
      $fire: <K extends keyof TActions & string>(action: K, ...args: ActionCallArgs<TActions, K>) => void
    }

export type LiveProxy<
  TState extends object,
  TActions = {},
  TRoomState = DefaultRoomState,
  TRoomEvents extends object = DefaultEventMap,
> = TState &
  Omit<LiveComponentProxy<TState, TRoomState, TRoomEvents>, ByNameKeys> &
  LiveCallsByName<TActions> &
  TActions

export type LiveProxyWithBroadcasts<
  TState extends object,
  TActions = {},
  TBroadcasts extends object = DefaultEventMap,
  TRoomState = DefaultRoomState,
  TRoomEvents extends object = DefaultEventMap,
> = TState &
  Omit<LiveComponentProxyWithBroadcasts<TState, TBroadcasts, TRoomState, TRoomEvents>, ByNameKeys> &
  LiveCallsByName<TActions> &
  TActions

export interface HybridComponentOptions<TState = Record<string, unknown>> {
  room?: string
  userId?: string
  autoMount?: boolean
  fallbackToLocal?: boolean
  debug?: boolean
  onConnect?: () => void
  onMount?: () => void
  onDisconnect?: () => void
  onRehydrate?: () => void
  onError?: (error: string, code: AnyLiveErrorCode) => void
  /** Sintaxe de método: aceita callbacks com o estado já tipado. */
  onStateChange?(state: TState, prevState: TState): void
}

export interface UseLiveComponentOptions<TState = Record<string, unknown>> extends HybridComponentOptions<TState> {
  debounce?: number
  optimistic?: boolean
  syncMode?: 'immediate' | 'debounced' | 'manual'
  persistState?: boolean
  /**
   * Identidade do estado salvo no navegador. Por padrão entram o componente, a
   * sala, o usuário e o estado inicial. Defina quando o estado inicial muda a
   * cada carga (valor aleatório, data) ou para separar componentes idênticos.
   */
  persistKey?: string
  debugLabel?: string
  /** Binary decoder for high-frequency binary state deltas. When set, the component will accept binary WebSocket frames and decode them into state deltas. */
  binaryDecoder?: (buffer: Uint8Array) => Partial<TState> | Record<string, unknown>
}

// ===== Reserved Props =====

const RESERVED_PROPS = new Set([
  '$state',
  '$connected',
  '$ready',
  '$loading',
  '$error',
  '$errorCode',
  '$status',
  '$componentId',
  '$dirty',
  '$authenticated',
  '$auth',
  '$call',
  '$callAndWait',
  '$fire',
  '$mount',
  '$unmount',
  '$refresh',
  '$set',
  '$onBroadcast',
  '$updateLocal',
  '$room',
  '$rooms',
  '$field',
  '$sync',
  'then',
  'toJSON',
  'valueOf',
  'toString',
  Symbol.toStringTag,
  Symbol.iterator,
])

/** @internal Exposed for tests. Subject to change without notice. */
export const _RESERVED_PROPS = RESERVED_PROPS

// ===== O componente, fora do React =====

interface Latest<TState> extends UseLiveComponentOptions<TState> {
  initialState: TState
}

/**
 * Quem monta, retoma, troca de sala e guarda o estado é o `LiveComponentHandle` do cliente, o mesmo do Vue e de uma página
 * sem framework. Aqui fica só o que é do React: avisar que há o que desenhar e chamar as funções do último render.
 */
function createScreen<TState extends object>(
  connection: HandleConnection,
  componentName: string,
  latest: RefObject<Latest<TState>>,
) {
  let version = 0
  const listeners = new Set<() => void>()
  const redraw = () => {
    version++
    for (const listener of listeners) listener()
  }
  let onBroadcast: ((event: LiveBroadcastEvent) => void) | null = null
  const { initialState, room, autoMount, debug } = latest.current

  const handle: LiveComponentHandle<TState> = new LiveComponentHandle<TState>(
    connection,
    componentName,
    { initialState, room, autoMount, debug },
    {
      replaceState: true,
      onChange: redraw,
      onPresence: redraw,
      onState: redraw,
      get saved() {
        if (latest.current.persistState === false) return null
        return (savedRoom: string | undefined, props: Partial<TState>) =>
          savedBy(componentName, savedRoom, props, latest)
      },
      fields: (host) => new PendingFields<keyof TState>({ ...host, notReady: () => notReady('$sync') }),
      mountWith: () => ({
        props: latest.current.initialState,
        userId: latest.current.userId,
        debugLabel: latest.current.debugLabel,
      }),
      // Depois do render que mostra o componente montado.
      onMounted: () => void setTimeout(() => latest.current.onMount?.(), 0),
      onRehydrate: () => void setTimeout(() => latest.current.onRehydrate?.(), 0),
      onLost: () => latest.current.onDisconnect?.(),
      onUpdate: (state, previous) => latest.current.onStateChange?.(state, previous),
      onBroadcast: (event) => onBroadcast?.(event),
    },
  )
  handle.onStateChange(redraw)
  handle.onError((message) => latest.current.onError?.(message, handle.errorCode ?? 'UNKNOWN'))

  /** O que o componente é agora, e não no último render. */
  const readiness = () => ({
    connected: connection.state.connected,
    rehydrating: handle.rehydrating,
    loading: handle.mounting && !handle.rehydrating,
    error: null,
    componentId: null,
  })
  const notReady = (action: string) => notReadyError(action, componentName, readiness())

  return {
    handle,
    // Criado acima, sempre.
    fields: handle.fields as PendingFields<keyof TState>,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    version: () => version,
    setBroadcast(handler: (event: LiveBroadcastEvent) => void) {
      onBroadcast = handler
    },
    /** Pronto de verdade: um handler pode ser de um render anterior à queda. */
    isLive: () => handle.mounted && connection.state.connected,
    notReady,
  }
}

/** O registro no navegador. O nome acompanha `userId` e `persistKey`, que podem chegar depois. */
function savedBy<TState extends object>(
  component: string,
  room: string | undefined,
  props: Partial<TState>,
  latest: RefObject<Latest<TState>>,
) {
  let known: { userId: string | undefined; persistKey: string | undefined; name: string } | undefined
  const name = () => {
    const { userId, persistKey } = latest.current
    if (!known || known.userId !== userId || known.persistKey !== persistKey) {
      known = { userId, persistKey, name: persistenceKey({ component, room, userId, props, persistKey }) }
    }
    return known.name
  }
  const enabled = () => latest.current.persistState !== false
  return {
    read: () => getRehydratableState(enabled(), name()),
    write: (signed: unknown, large?: boolean) =>
      persistState(enabled(), name(), signed, room, latest.current.userId, large),
    clear: () => clearPersistedState(enabled(), name()),
  }
}

// ===== Main Hook =====

export function useLiveComponent<
  TState extends object,
  TActions = {},
  TBroadcasts extends object = DefaultEventMap,
  TRoomState = DefaultRoomState,
  TRoomEvents extends object = DefaultEventMap,
>(
  componentName: string,
  initialState: TState,
  options: UseLiveComponentOptions<TState> = {},
): LiveProxyWithBroadcasts<TState, TActions, TBroadcasts, TRoomState, TRoomEvents> {
  const {
    debounce = 150,
    optimistic = true,
    syncMode = 'debounced',
    fallbackToLocal = true,
    room,
    autoMount = true,
    binaryDecoder,
    onConnect,
  } = options
  const { connected, authenticated, $auth, link } = useLiveComponents()

  // As funções e as props do último render, para o que acontece fora dele.
  const latest = useRef<Latest<TState>>({ ...options, initialState })
  latest.current = { ...options, initialState }

  const [screen] = useState(() => createScreen<TState>(link, componentName, latest))
  const { handle, fields } = screen
  const version = useSyncExternalStore(screen.subscribe, screen.version, screen.version)

  // ===== O que muda nas props =====

  // Antes de montar, a tela mostra o estado inicial atual, não o do HTML: um valor que só existe no navegador chega logo
  // após a hidratação. Depois, não muda quem o componente é.
  const digest = handle.begun ? null : persistenceKey({ component: componentName, props: initialState })
  const shownDigest = useRef(digest)
  useEffect(() => {
    if (digest === null || digest === shownDigest.current) return
    shownDigest.current = digest
    handle.setInitialState(latest.current.initialState)
  }, [digest, handle])

  const hasDecoder = binaryDecoder !== undefined
  useEffect(() => {
    if (!hasDecoder) return
    return handle.setBinaryDecoder((buffer) => (latest.current.binaryDecoder?.(buffer) ?? {}) as Partial<TState>)
  }, [handle, hasDecoder])

  useEffect(() => handle.setRoom(room), [handle, room])

  const knownAutoMount = useRef(autoMount)
  useEffect(() => {
    if (knownAutoMount.current === autoMount) return
    knownAutoMount.current = autoMount
    handle.setAutoMount(autoMount)
  }, [handle, autoMount])

  // ===== Entrar e sair da tela =====

  // A saída espera um instante: o Strict Mode desmonta e monta de novo na hora, e o componente do servidor não pode cair
  // entre um e outro.
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    clearTimeout(leaving.current)
    handle.start()
    return () => {
      leaving.current = setTimeout(() => handle.stop(), 0)
    }
  }, [handle])

  const wasConnected = useRef(connected)
  useEffect(() => {
    if (!wasConnected.current && connected) onConnect?.()
    wasConnected.current = connected
  }, [connected, onConnect])

  // ===== O que a tela chama =====

  const commands = useMemo(() => {
    const request = async (action: string, payload: unknown, timeout: number): Promise<WebSocketResponse> => {
      if (!screen.isLive()) throw screen.notReady(action)
      return handle.request(action, payload, timeout)
    }
    return {
      request,
      call: async (action: string, payload?: unknown) => {
        await request(action, payload, 5000)
      },
      // Contrato histórico: devolve a resposta inteira; o chamador escolhe R.
      callAndWait: async <R = WebSocketResponse>(action: string, payload?: unknown, timeout = 10000): Promise<R> =>
        (await request(action, payload, timeout)) as R,
      fire: (action: string, payload?: unknown) => {
        if (screen.isLive()) handle.fire(action, payload)
      },
      unmount: () => handle.unmount(),
      sync: () => fields.sendAll(),
      /** Como `$sync`, mas a recusa só aparece em `$error`. */
      refresh: () => fields.sendAll().catch(() => {}),
      updateLocal: (updates: Partial<TState>) => handle.updateLocal(updates),
    }
  }, [screen, handle, fields])

  const mount = useMemo(
    () => async () => {
      await handle.mount()
      if (!fallbackToLocal && !handle.mounted && handle.error !== null) {
        throw new LiveError(handle.errorCode ?? 'UNKNOWN', handle.error)
      }
    },
    [handle, fallbackToLocal],
  )

  const setProperty = useMemo(
    () =>
      async <K extends keyof TState>(key: K, value: unknown) => {
        const trigger = syncMode === 'manual' ? 'manual' : 'change'
        fields.set(
          key,
          { value, room: latest.current.room, trigger, typed: false },
          syncMode === 'debounced' ? debounce : undefined,
        )
        // A recusa aparece em `$error`.
        if (syncMode === 'immediate') await fields.send(key).catch(() => {})
      },
    [fields, debounce, syncMode],
  )

  // ===== Proxy =====

  // `version` muda a cada coisa que o handle tem de novo; o resto é o que este render mostra.
  return useMemo(() => {
    const { componentId, error, errorCode, rehydrating } = handle
    const stateData = handle.state as TState
    const readiness = { connected, rehydrating, loading: handle.mounting && !rehydrating, error, componentId }
    // Os genéricos da sala vêm da classe do servidor, escolhida por quem chama.
    const rooms = handle.roomManager as unknown as RoomManager<TRoomState, TRoomEvents>

    const fieldBinding = <K extends keyof TState>(key: K, opts: FieldOptions = {}): FieldBinding => {
      const { syncOn = 'change', debounce: fieldDebounce = debounce, transform } = opts
      const field = fields.get(key)
      return {
        name: String(key),
        // Digitado e ainda não aceito pelo servidor vale mais que o estado: sem isto o
        // texto sumia do campo quando o envio não podia sair (componente não montado).
        value: toInputValue(field ? field.value : stateData[key]),

        onChange: (e: FieldChangeEvent) => {
          let value: unknown = e.target.value
          if (e.target.type === 'checkbox') value = e.target.checked
          if (transform) value = transform(value)

          const trigger = syncMode === 'manual' ? 'manual' : syncOn
          fields.set(
            key,
            { value, room: latest.current.room, trigger, typed: true },
            trigger === 'change' ? fieldDebounce : undefined,
          )
        },

        onBlur: () => fields.blur(key, handle.state[key]),
      }
    }

    return new Proxy({} as LiveProxyWithBroadcasts<TState, TActions, TBroadcasts, TRoomState, TRoomEvents>, {
      get(_, prop: string | symbol) {
        if (typeof prop === 'symbol') {
          if (prop === Symbol.toStringTag) return 'LiveComponent'
          return undefined
        }

        switch (prop) {
          case '$state':
            return handle.state
          case '$connected':
            return connected
          case '$ready':
            return isReady(readiness)
          case '$loading':
            return readiness.loading
          case '$error':
            return error
          case '$errorCode':
            return errorCode
          case '$status':
            return computeStatus(readiness)
          case '$componentId':
            return componentId
          case '$dirty':
            return fields.size > 0
          case '$authenticated':
            return authenticated
          case '$auth':
            return $auth
          case '$call':
            return commands.call
          case '$callAndWait':
            return commands.callAndWait
          case '$fire':
            return commands.fire
          case '$mount':
            return mount
          case '$unmount':
            return commands.unmount
          case '$refresh':
            return commands.refresh
          case '$set':
            return setProperty
          case '$field':
            return fieldBinding
          case '$sync':
            return commands.sync
          case '$onBroadcast':
            return screen.setBroadcast
          case '$updateLocal':
            return commands.updateLocal
          case '$room':
            return rooms.createProxy()
          case '$rooms':
            return rooms.getJoinedRooms()
          // Não são actions: o JavaScript os procura sozinho (await, JSON.stringify, texto).
          case 'then':
          case 'valueOf':
            return undefined
          case 'toJSON':
            return () => ({ ...stateData })
          case 'toString':
            return () => `[LiveComponent ${componentName}]`
        }

        // State property
        if (prop in stateData) {
          const field = fields.get(prop as keyof TState)
          if (field && (optimistic || field.typed)) return field.value
          return stateData[prop as keyof TState]
        }

        // Action (anything not in state or reserved)
        return async (...args: unknown[]) => {
          // Footgun guard (issue #49): actions forward a SINGLE payload object.
          // Calling `list.spawn(a, b)` silently drops `b` (becomes undefined on
          // the server). TS can't catch it because the method signature on the
          // class is the dev's own. Warn loudly in dev; zero cost in prod.
          if (process.env.NODE_ENV !== 'production' && args.length > 1) {
            console.warn(
              `[live-react] action "${String(prop)}" was called with ${args.length} positional ` +
                `arguments, but Live actions forward only ONE payload object — the rest are dropped. ` +
                `Use a single object: ${String(prop)}({ ... }) and read it as the first parameter on the server.`,
            )
          }
          return (await commands.request(prop, args[0], 10000)).result
        }
      },

      set(_, prop: string | symbol, value) {
        if (typeof prop === 'symbol' || RESERVED_PROPS.has(prop as string)) return false
        setProperty(prop as keyof TState, value)
        return true
      },

      has(_, prop) {
        if (typeof prop === 'symbol') return false
        return RESERVED_PROPS.has(prop) || prop in stateData
      },

      ownKeys() {
        return [
          ...Object.keys(stateData),
          '$state',
          '$connected',
          '$ready',
          '$loading',
          '$error',
          '$errorCode',
          '$status',
          '$componentId',
          '$dirty',
          '$authenticated',
          '$auth',
          '$call',
          '$callAndWait',
          '$fire',
          '$mount',
          '$unmount',
          '$refresh',
          '$set',
          '$field',
          '$sync',
          '$onBroadcast',
          '$updateLocal',
          '$room',
          '$rooms',
        ]
      },
    })
  }, [
    version,
    handle,
    fields,
    screen,
    connected,
    authenticated,
    $auth,
    commands,
    mount,
    setProperty,
    optimistic,
    debounce,
    syncMode,
    componentName,
  ])
}

/** Converte o valor do estado para o que `<input value>` aceita (o React stringifica o resto). */
function toInputValue(value: unknown): FieldInputValue {
  if (typeof value === 'string' || typeof value === 'number') return value
  if (Array.isArray(value) && value.every((v): v is string => typeof v === 'string')) return value
  if (value === null || value === undefined) return ''
  return String(value)
}

// ===== Factory =====

export function createLiveComponent<
  TState extends object,
  TActions = {},
  TBroadcasts extends object = DefaultEventMap,
  TRoomState = DefaultRoomState,
  TRoomEvents extends object = DefaultEventMap,
>(
  componentName: string,
  defaultOptions: Omit<UseLiveComponentOptions<TState>, keyof HybridComponentOptions<TState>> = {},
) {
  return function useComponent(
    initialState: TState,
    options: UseLiveComponentOptions<TState> = {},
  ): LiveProxyWithBroadcasts<TState, TActions, TBroadcasts, TRoomState, TRoomEvents> {
    return useLiveComponent<TState, TActions, TBroadcasts, TRoomState, TRoomEvents>(componentName, initialState, {
      ...defaultOptions,
      ...options,
    })
  }
}
