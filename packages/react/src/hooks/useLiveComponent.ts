'use client'
// @fluxstack/live-react - useLiveComponent Hook
//
// Proxy-based state access for Live Components.
// Access server state as if they were local variables (Livewire-style).
//
// Usage:
//   const clock = useLiveComponent('LiveClock', { currentTime: '', format: '24h' })
//   console.log(clock.currentTime)  // "14:30:25"
//   clock.format = '12h'            // auto-syncs to server
//   await clock.setTimeFormat({ format: '24h' })  // call action

import { useRef, useMemo, useState, useEffect, useCallback } from 'react'
import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'
import { useLiveComponents } from '../LiveComponentsProvider'
import {
  RoomManager,
  accessOf,
  persistState,
  persistenceKey,
  getRehydratableState,
  clearPersistedState,
  clientMessages,
  readBroadcast,
  readErrorMessage,
  applyDelta,
  signatureReader,
  stateSync,
  readErrorCode,
  isLiveError,
  LiveError,
  MOUNT_TIMEOUT_MS,
  responseError,
  readMountResult,
  readRehydrateResult,
  readStateDelta,
  readStateRehydrated,
  readStateUpdate,
  toRecord,
} from '@fluxstack/live-client'
import type { RoomProxy, RoomServerMessage } from '@fluxstack/live-client'
import type {
  ActionCallArgs,
  ActionCallResult,
  AnyLiveErrorCode,
  SignedState,
  WebSocketResponse,
} from '@fluxstack/live'
import { generateId } from '@fluxstack/live-client'
import { computeStatus, isReady, notReadyError as makeNotReadyError } from './readiness'
import { PendingFields } from './pendingFields'

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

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

// ===== Zustand Store =====

interface Store<T> {
  state: T
  status: 'synced' | 'disconnected'
  updateState: (newState: T) => void
}

function createStore<T>(initialState: T) {
  return create<Store<T>>()(
    subscribeWithSelector((set) => ({
      state: initialState,
      status: 'disconnected',
      updateState: (newState: T) => set({ state: newState, status: 'synced' }),
    })),
  )
}

/** Falha exposta em `$error` / `$errorCode`. */
interface Failure {
  message: string
  code: AnyLiveErrorCode
}

function toFailure(err: unknown): Failure {
  return { message: errorMessage(err), code: isLiveError(err) ? err.code : 'UNKNOWN' }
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
    persistState: persistEnabled = true,
    persistKey,
    fallbackToLocal = true,
    room,
    userId,
    autoMount = true,
    debug = false,
    onConnect,
    onMount,
    onDisconnect,
    onRehydrate,
    onError,
    onStateChange,
    binaryDecoder,
  } = options

  const {
    connected,
    authenticated: wsAuthenticated,
    $auth: wsAuth,
    sendMessage,
    sendMessageAndWait,
    registerComponent,
    registerBinaryHandler,
    registerRoomBinaryHandler,
    sendRoomWrite,
    whenAuthSettled,
  } = useLiveComponents()

  // Refs
  const instanceId = useRef(generateId())
  const storeRef = useRef<ReturnType<typeof createStore<TState>> | null>(null)
  if (!storeRef.current) storeRef.current = createStore(initialState)
  const store = storeRef.current

  const [localVersion, setLocalVersion] = useState(0)
  const mountedRef = useRef(false)
  /** Deve estar montado sempre que houver conexão; `$mount()`, `$unmount()` e a opção `autoMount` mudam. */
  const wantedRef = useRef(autoMount)
  /** Houve um `$unmount()` e nada montou depois: o próximo mount começa do zero, sem o estado assinado. */
  const freshRef = useRef(false)
  /** Mount ou retomada em andamento, enquanto `mountingRef` ou `rehydratingRef`. */
  const underwayRef = useRef<Promise<void>>(Promise.resolve())
  const mountingRef = useRef(false)
  const rehydratingRef = useRef(false)
  const lastComponentIdRef = useRef<string | null>(null)
  const hookAliveRef = useRef(true)
  /** Id com que o efeito registrou o componente na conexão. */
  const registeredIdRef = useRef<string | null>(null)
  const broadcastHandlerRef = useRef<((event: LiveBroadcastEvent) => void) | null>(null)
  const roomMessageHandlers = useRef<Set<(msg: RoomServerMessage) => void>>(new Set())
  const roomManagerRef = useRef<RoomManager<TRoomState, TRoomEvents> | null>(null)
  const resumeFnRef = useRef<(() => Promise<void>) | null>(null)
  // Handler refs — keep registration effect stable across state updates
  const handlersRef = useRef({ onStateChange, onRehydrate, onError })
  handlersRef.current = { onStateChange, onRehydrate, onError }
  // Estado inicial com que o componente monta: até lá acompanha as props (um valor que
  // só existe no navegador chega logo após a hidratação); depois, não muda quem ele é.
  const mountStartedRef = useRef(false)
  const mountPropsRef = useRef(initialState)
  if (!mountStartedRef.current) mountPropsRef.current = initialState
  const mountProps = mountPropsRef.current
  const persistName = useMemo(
    () => persistenceKey({ component: componentName, room, userId, props: mountProps, persistKey }),
    [componentName, room, userId, mountProps, persistKey],
  )
  const propsDigest = useMemo(
    () => persistenceKey({ component: componentName, props: mountProps }),
    [componentName, mountProps],
  )
  // Assinatura mais recente desta instância: numa reconexão vale mais que o
  // localStorage, que componentes idênticos na mesma página compartilham.
  const latestSignedRef = useRef<SignedState | null>(null)
  // Sala com que o componente atual foi montado: a prop `room` pode mudar depois.
  const mountedRoomRef = useRef(room)
  const roomRef = useRef(room)
  roomRef.current = room
  const rememberSigned = (signed: SignedState, large = false): boolean => {
    // Já trocou de sala: seria o estado da sala antiga salvo na chave da nova.
    if (mountedRoomRef.current !== room) return true
    latestSignedRef.current = signed
    return persistState(persistEnabled, persistName, signed, room, userId, large)
  }
  const forgetSigned = () => {
    latestSignedRef.current = null
    clearPersistedState(persistEnabled, persistName)
  }
  const rememberSignedRef = useRef(rememberSigned)
  rememberSignedRef.current = rememberSigned
  const binaryDecoderRef = useRef(binaryDecoder)
  binaryDecoderRef.current = binaryDecoder

  // State
  const stateData = store((s) => s.state)
  const updateState = store((s) => s.updateState)
  const [componentId, setComponentId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const error = failure?.message ?? null
  const [rehydrating, setRehydrating] = useState(false)
  const [mountFailed, setMountFailed] = useState(false)
  const [authDenied, setAuthDenied] = useState(false)

  // Antes de montar, a tela mostra o estado inicial atual, não o do HTML.
  const shownDigestRef = useRef(propsDigest)
  useEffect(() => {
    if (shownDigestRef.current === propsDigest) return
    shownDigestRef.current = propsDigest
    updateState(mountPropsRef.current)
  }, [propsDigest, updateState])

  const log = useCallback(
    (msg: string, data?: unknown) => {
      if (debug) console.log(`[${componentName}] ${msg}`, data || '')
    },
    [debug, componentName],
  )

  // ===== Pending Fields =====
  // Lido por timers: o valor no fechamento seria o de quando a tecla foi digitada.
  const connectedRef = useRef(connected)
  connectedRef.current = connected
  /** Id do componente vivo no servidor. Pelos refs: um handler pode ser de um render anterior à reconexão. */
  const liveId = useCallback(() => (mountedRef.current && connectedRef.current ? lastComponentIdRef.current : null), [])

  /** A falha em `$error`, quando veio de um campo: some quando um envio posterior é aceito. */
  const fieldFailureRef = useRef<Failure | null>(null)
  const pendingRef = useRef<PendingFields<keyof TState> | null>(null)
  pendingRef.current ??= new PendingFields<keyof TState>({
    target: () => {
      const id = liveId()
      return id ? { id, room: mountedRoomRef.current } : null
    },
    send: (id, key, value) => sendMessageAndWait(clientMessages.callAction(id, 'setValue', { key, value }), 5000),
    notReady: () => notReadyError('$sync'),
    onChange: () => setLocalVersion((v) => v + 1),
    onError: (err) => setFailure((fieldFailureRef.current = toFailure(err))),
    onRecovered: () => setFailure((current) => (current === fieldFailureRef.current ? null : current)),
  })
  const pending = pendingRef.current

  const setProperty = useCallback(
    async <K extends keyof TState>(key: K, value: unknown) => {
      const trigger = syncMode === 'manual' ? 'manual' : 'change'
      pending.set(
        key,
        { value, room: roomRef.current, trigger, typed: false },
        syncMode === 'debounced' ? debounce : undefined,
      )
      // A recusa aparece em `$error`.
      if (syncMode === 'immediate') await pending.send(key).catch(() => {})
    },
    [pending, debounce, syncMode],
  )

  useEffect(() => {
    if (componentId && connected) pending.sendDue()
  }, [componentId, connected, pending])

  /** Entrega ao componente os campos pendentes e o desmonta no servidor. */
  const release = useCallback(
    (id: string) => {
      pending.leave(mountedRoomRef.current, (key, value) => {
        sendMessage(clientMessages.callAction(id, 'setValue', { key, value }, false)).catch(() => {})
      })
      sendMessage(clientMessages.unmount(id)).catch(() => {})
    },
    [pending, sendMessage],
  )

  // ===== Mount =====
  const mount = useCallback(async () => {
    if (!connected || mountedRef.current || mountingRef.current || rehydratingRef.current) return

    mountStartedRef.current = true
    mountedRoomRef.current = room
    mountingRef.current = true
    setLoading(true)
    setFailure(null)

    try {
      // Antes do login terminar, `onMount` veria um anônimo e o componente protegido seria recusado.
      if (whenAuthSettled && !(await whenAuthSettled())) {
        throw new LiveError('CONNECTION_LOST', 'Connection lost before mounting')
      }
      if (!hookAliveRef.current || !wantedRef.current) return
      const response = await sendMessageAndWait(
        clientMessages.mount(instanceId.current, {
          component: componentName,
          props: toRecord(initialState),
          room,
          userId,
          debugLabel: options.debugLabel,
          listOps: true,
        }),
        MOUNT_TIMEOUT_MS,
      )

      const result = response?.success ? readMountResult(response) : null
      if (result) {
        const newId = result.componentId
        // A tela fechou (ou `$unmount()`) antes da resposta: sem isto o componente (e o lugar dele nas
        // salas) ficaria no servidor até a conexão cair.
        if (!hookAliveRef.current || !wantedRef.current) return release(newId)
        setMountFailed(false)
        freshRef.current = false
        setComponentId(newId)
        lastComponentIdRef.current = newId
        mountedRef.current = true

        if (result.signedState) {
          rememberSignedRef.current(result.signedState)
        }
        if (result.initialState && roomRef.current === room) {
          // Estado inicial vindo do servidor: chaves do estado deste componente.
          updateState(result.initialState as TState)
        }

        log('Mounted', newId)
        setTimeout(() => onMount?.(), 0)
      } else {
        throw response ? responseError(response, 'Mount failed') : new Error('Mount failed')
      }
    } catch (err) {
      if (!wantedRef.current) return
      const failed = toFailure(err)
      setFailure(failed)
      // Pelo texto também: servidores antigos não mandam `code`.
      if (failed.code === 'AUTH_DENIED' || failed.message.includes('AUTH_DENIED')) setAuthDenied(true)
      // Queda no meio do pedido não é recusa: a próxima conexão tenta de novo.
      if (failed.code !== 'CONNECTION_LOST' && failed.code !== 'NOT_CONNECTED') setMountFailed(true)
      onError?.(failed.message, failed.code)
      if (!fallbackToLocal) throw err
    } finally {
      setLoading(false)
      mountingRef.current = false
    }
  }, [
    connected,
    componentName,
    initialState,
    room,
    userId,
    sendMessageAndWait,
    whenAuthSettled,
    updateState,
    log,
    onMount,
    onError,
    fallbackToLocal,
    release,
  ])

  // ===== Unmount =====
  const unmount = useCallback(() => {
    if (mountedRef.current && lastComponentIdRef.current) release(lastComponentIdRef.current)
    mountedRef.current = false
    lastComponentIdRef.current = null
    setComponentId(null)
  }, [release])

  const mountByHand = useCallback(async () => {
    wantedRef.current = true
    // Uma retomada abandonada por `$unmount()` monta do zero quando termina (ver `resume`).
    if (!mountingRef.current && !rehydratingRef.current) underwayRef.current = mount()
    await underwayRef.current
  }, [mount])

  const unmountByHand = useCallback(async () => {
    wantedRef.current = false
    freshRef.current = true
    latestSignedRef.current = null
    unmount()
  }, [unmount])

  /** O usuário mudou e perdeu o acesso: some com o que era dele. Volta depois de outro login. */
  const dropForeignState = () => {
    mountedRef.current = false
    lastComponentIdRef.current = null
    pending.clear()
    updateState(mountPropsRef.current)
    setComponentId(null)
    setAuthDenied(true)
    setMountFailed(true)
  }
  const dropForeignStateRef = useRef(dropForeignState)
  dropForeignStateRef.current = dropForeignState

  // ===== Rehydrate =====
  /**
   * `'retry'`: caiu ou demorou demais; o estado salvo continua bom e a próxima conexão tenta de novo.
   * `false` também quando houve um `$unmount()` no meio: o estado não serve mais.
   */
  const rehydrate = useCallback(async (): Promise<boolean | 'retry'> => {
    if (!connected || rehydratingRef.current || mountingRef.current || mountedRef.current) return false

    mountStartedRef.current = true
    if (!persistEnabled || freshRef.current) return false
    const persisted = latestSignedRef.current
      ? { signedState: latestSignedRef.current, room, userId }
      : getRehydratableState(persistEnabled, persistName)
    if (!persisted) return false

    mountedRoomRef.current = room
    rehydratingRef.current = true
    setRehydrating(true)
    try {
      // O servidor só devolve o estado de um usuário logado a uma conexão que já fez login.
      if (whenAuthSettled && !(await whenAuthSettled())) return 'retry'
      if (!hookAliveRef.current) return 'retry'
      if (freshRef.current) return false
      // O servidor lê `payload.component` (antes ia `componentName` → sempre recusado).
      const response = await sendMessageAndWait(
        clientMessages.rehydrate(lastComponentIdRef.current || instanceId.current, {
          component: componentName,
          signedState: persisted.signedState,
          room: persisted.room,
          userId: persisted.userId,
          listOps: true,
        }),
        MOUNT_TIMEOUT_MS,
      )

      const result = response?.success ? readRehydrateResult(response) : null
      if (result) {
        if (!hookAliveRef.current || freshRef.current) {
          release(result.newComponentId)
          return false
        }
        setFailure(null)
        // O estado re-hidratado chega em STATE_REHYDRATED (entregue ao registrar o novo id);
        // o de um singleton vem na resposta.
        if (result.initialState) updateState(result.initialState as TState)
        setComponentId(result.newComponentId)
        lastComponentIdRef.current = result.newComponentId
        mountedRef.current = true
        setTimeout(() => onRehydrate?.(), 0)
        return true
      }
      forgetSigned()
      return false
    } catch (err) {
      if (freshRef.current) return false
      if (isLiveError(err, 'CONNECTION_LOST') || isLiveError(err, 'NOT_CONNECTED')) return 'retry'
      // Demorou, não recusou: montar do zero agora perderia o estado que ainda vale.
      if (isLiveError(err, 'TIMEOUT')) {
        setFailure(toFailure(err))
        setMountFailed(true)
        onError?.(err.message, err.code)
        return 'retry'
      }
      // Sem permissão agora não quer dizer estado inválido: vale depois de um novo login.
      if (!isLiveError(err, 'AUTH_DENIED')) forgetSigned()
      return false
    } finally {
      rehydratingRef.current = false
      setRehydrating(false)
    }
  }, [
    connected,
    componentName,
    persistEnabled,
    persistName,
    room,
    userId,
    sendMessageAndWait,
    whenAuthSettled,
    updateState,
    onRehydrate,
    onError,
    release,
  ])

  /** Retoma o estado salvo; sem ele, ou se o servidor o recusar, monta do zero. */
  const resume = useCallback(() => {
    if (mountingRef.current || rehydratingRef.current) return underwayRef.current
    const work = async () => {
      const outcome = await rehydrate()
      if (outcome === false && hookAliveRef.current && wantedRef.current && !mountedRef.current) await mount()
    }
    return (underwayRef.current = work())
  }, [rehydrate, mount])
  resumeFnRef.current = resume

  // Build a precise error explaining WHY an action can't run right now.
  // Differentiates "WebSocket down" from "component not mounted yet" (#35).
  const notReadyError = (action: string): Error =>
    makeNotReadyError(action, componentName, {
      connected: connectedRef.current,
      rehydrating: rehydratingRef.current,
      loading: mountingRef.current,
      error: null,
      componentId: null,
    })

  // ===== Call Action =====
  /** Os campos já agendados saem antes, para a action encontrar no servidor o que está na tela. */
  const request = useCallback(
    async (action: string, payload: unknown, timeout: number): Promise<WebSocketResponse> => {
      const id = liveId()
      if (!id) throw notReadyError(action)
      pending.sendDue()
      const response = await sendMessageAndWait(clientMessages.callAction(id, action, payload), timeout)
      if (!response.success) throw responseError(response, 'Action failed')
      return response
    },
    [liveId, pending, sendMessageAndWait],
  )

  const call = useCallback(
    async (action: string, payload?: unknown) => {
      await request(action, payload, 5000)
    },
    [request],
  )

  const callAndWait = useCallback(
    // Contrato histórico: devolve a resposta inteira; o chamador escolhe R.
    async <R = WebSocketResponse>(action: string, payload?: unknown, timeout = 10000): Promise<R> =>
      (await request(action, payload, timeout)) as R,
    [request],
  )

  // ===== Fire (fire-and-forget, no response) =====
  const fire = useCallback(
    (action: string, payload?: unknown) => {
      const id = liveId()
      if (!id) return
      pending.sendDue()
      sendMessage(clientMessages.callAction(id, action, payload, false)).catch(() => {})
    },
    [liveId, pending, sendMessage],
  )

  // ===== Sync =====
  const sync = useCallback(() => pending.sendAll(), [pending])
  /** Como `$sync`, mas a recusa só aparece em `$error`. */
  const refresh = useCallback(() => pending.sendAll().catch(() => {}), [pending])

  // ===== Field Binding =====
  const createFieldBinding = useCallback(
    <K extends keyof TState>(key: K, opts: FieldOptions = {}): FieldBinding => {
      const { syncOn = 'change', debounce: fieldDebounce = debounce, transform } = opts
      const field = pending.get(key)
      // Digitado e ainda não aceito pelo servidor vale mais que o estado: sem isto o
      // texto sumia do campo quando o envio não podia sair (componente não montado).
      const currentValue = field ? field.value : stateData[key]

      return {
        name: String(key),
        value: toInputValue(currentValue),

        onChange: (e: FieldChangeEvent) => {
          let value: unknown = e.target.value
          if (e.target.type === 'checkbox') value = e.target.checked
          if (transform) value = transform(value)

          const trigger = syncMode === 'manual' ? 'manual' : syncOn
          pending.set(
            key,
            { value, room: roomRef.current, trigger, typed: true },
            trigger === 'change' ? fieldDebounce : undefined,
          )
        },

        onBlur: () => pending.blur(key, store.getState().state[key]),
      }
    },
    [stateData, debounce, syncMode, pending, store, localVersion],
  )

  // Tracks whether this hook instance is still mounted. Async callbacks
  // (resume(), setTimeout) and the message callback consult it, so a
  // fast unmount (Strict Mode, route change mid-flight) cannot resurrect state
  // on a disposed instance.
  // Efeito próprio, sem deps e ANTES do registro: registerComponent entrega na
  // hora o que chegou antes (STATE_REHYDRATED, ROOM_JOINED); se a flag só fosse
  // religada depois, essas mensagens seriam descartadas.
  useEffect(() => {
    hookAliveRef.current = true
    return () => {
      hookAliveRef.current = false
    }
  }, [])

  // ===== Register with WebSocket =====
  // Minimal deps — this effect must only re-run when componentId changes.
  // All other values are read from refs (handlersRef, rememberSignedRef, binaryDecoderRef)
  // to prevent unregister/register churn on every state update.
  useEffect(() => {
    if (!componentId) return

    // Uma rajada de operações que não encaixam pede o estado inteiro uma vez só.
    const sync = stateSync(() => {
      sendMessage(clientMessages.sync(componentId)).catch(() => {})
    })
    const signatures = signatureReader((payload) => {
      sendMessage(clientMessages.signaturePatches(componentId, payload)).catch(() => {})
    })
    // Register binary handler if a binaryDecoder is provided. Before registerComponent,
    // which delivers what arrived earlier (read via ref so
    // swapping the decoder does not force re-registration).
    let unregisterBinary: (() => void) | undefined
    if (binaryDecoderRef.current) {
      unregisterBinary = registerBinaryHandler(componentId, (payload: Uint8Array) => {
        try {
          const decoder = binaryDecoderRef.current
          if (!decoder) return
          const delta = decoder(payload)
          const oldState = store.getState().state
          const mergedState = applyDelta(oldState, delta)
          updateState(mergedState)
          handlersRef.current.onStateChange?.(mergedState, oldState)
        } catch (e) {
          console.error('Binary decode error:', e)
        }
      })
    }

    registeredIdRef.current = componentId
    const unregister = registerComponent(componentId, (message: WebSocketResponse) => {
      // Message routed via connection's map may arrive in the gap between
      // unmount and unregister(). Dropping it avoids poisoning zustand with
      // state that will resurface on the next mount.
      if (!hookAliveRef.current || lastComponentIdRef.current !== componentId) return
      const persistSigned = (signedState: SignedState) => {
        rememberSignedRef.current(signedState)
      }
      switch (message.type) {
        case 'STATE_UPDATE': {
          const update = readStateUpdate(message)
          if (update) {
            sync.arrived()
            const oldState = store.getState().state
            // Estado completo vindo do servidor: chaves do estado deste componente.
            const newState = update.state as TState
            updateState(newState)
            handlersRef.current.onStateChange?.(newState, oldState)
            if (update.signedState) persistSigned(update.signedState)
            signatures.arrived()
          }
          break
        }
        case 'STATE_DELTA': {
          const delta = readStateDelta(message)
          if (delta) {
            const oldState = store.getState().state
            // Operação de lista que não encaixa no que há aqui: o servidor manda o estado inteiro.
            const mergedState = applyDelta(oldState, delta, sync.ask)
            updateState(mergedState)
            handlersRef.current.onStateChange?.(mergedState, oldState)
          }
          break
        }
        case 'STATE_SIGNATURE': {
          // Renovação throttled da assinatura (depois de deltas). Persistir a mais
          // recente: a re-hidratação reenvia o que estiver salvo — com a do mount o
          // componente voltaria ao estado inicial.
          signatures.read(message, latestSignedRef.current, (signed, large) => rememberSignedRef.current(signed, large))
          break
        }
        case 'STATE_REHYDRATED': {
          const rehydrated = readStateRehydrated(message)
          if (rehydrated) {
            setComponentId(rehydrated.newComponentId)
            lastComponentIdRef.current = rehydrated.newComponentId
            updateState(rehydrated.state as TState)
            // Nova assinatura (versão+1): a próxima re-hidratação parte dela.
            if (rehydrated.signedState) persistSigned(rehydrated.signedState)
            setRehydrating(false)
            handlersRef.current.onRehydrate?.()
          }
          break
        }
        case 'BROADCAST': {
          // A conexão entrega a todos os componentes da página, inclusive os de outras salas.
          if (message.room !== undefined && message.room !== mountedRoomRef.current) break
          const broadcast = readBroadcast(message)
          if (broadcast) broadcastHandlerRef.current?.(broadcast)
          break
        }
        case 'ERROR': {
          // O servidor põe `error` no topo; eventos emit('ERROR') trazem em payload.error.
          const errorText = readErrorMessage(message) || 'Unknown error'
          const code = readErrorCode(message)
          // A recusa de uma escrita numa sala: `onError` já vê o estado desfeito.
          for (const handler of roomMessageHandlers.current) {
            handler(message as WebSocketResponse & RoomServerMessage)
          }
          setFailure({ message: errorText, code })
          if (message.unmounted) dropForeignStateRef.current()
          handlersRef.current.onError?.(errorText, code)
          break
        }
        case 'ROOM_EVENT':
        case 'ROOM_STATE':
        case 'ROOM_SYSTEM':
        case 'ROOM_JOINED':
        case 'ROOM_LEFT':
          // Frames de sala (JSON) chegam com roomId/event/data no topo.
          for (const handler of roomMessageHandlers.current) {
            handler(message as WebSocketResponse & RoomServerMessage)
          }
          break
      }
    })

    return () => {
      sync.arrived()
      registeredIdRef.current = null
      unregister()
      unregisterBinary?.()
    }
  }, [componentId, registerComponent, registerBinaryHandler, updateState, sendMessage])

  // ===== Room Change =====
  // A sala é definida no mount: mudou a prop `room`, sai o componente antigo e
  // entra outro. Uma troca durante o mount é tratada quando ele termina. Fica antes da
  // montagem automática: ela não pode levar para a sala nova o estado assinado da antiga.
  useEffect(() => {
    if (mountedRoomRef.current === room) return
    // O estado assinado é da sala antiga; o da nova, se houver, está no navegador.
    latestSignedRef.current = null
    if (componentId) {
      // O efeito de montagem automática remonta ao ver que não há componente.
      unmount()
    } else if (mountFailed) {
      mountedRoomRef.current = room
      setMountFailed(false)
      setFailure(null)
    }
    // Nada da sala anterior fica na tela, mesmo que a nova recuse.
    pending.keepOnly(room)
    updateState(mountPropsRef.current)
  }, [room, componentId, mountFailed, unmount, pending, updateState])

  // ===== Auto Mount =====
  const autoMountRef = useRef(autoMount)
  useEffect(() => {
    if (autoMountRef.current !== autoMount) {
      autoMountRef.current = autoMount
      // Desligar não desmonta o que já está montado, só evita montar.
      wantedRef.current = autoMount || mountedRef.current || mountingRef.current || rehydratingRef.current
    }
    if (
      connected &&
      wantedRef.current &&
      !mountedRef.current &&
      !componentId &&
      !mountingRef.current &&
      !rehydrating &&
      !mountFailed
    ) {
      void resume()
    }
  }, [connected, autoMount, resume, componentId, rehydrating, mountFailed])

  // ===== Auto Re-mount on Auth Change =====
  // Com os papéis e permissões: quem perdeu o acesso volta quando ele é devolvido. É só um novo pedido de mount: quem
  // decide é o servidor.
  const identity = accessOf(wsAuthenticated, wsAuth.session)
  const prevIdentityRef = useRef(identity)
  useEffect(() => {
    const changed = prevIdentityRef.current !== identity
    prevIdentityRef.current = identity

    if (changed && identity !== null && authDenied) {
      log('User or roles changed, retrying mount...')
      setAuthDenied(false)
      setMountFailed(false)
      setFailure(null)
      mountedRef.current = false
      mountingRef.current = false
      const timer = setTimeout(() => {
        if (!hookAliveRef.current) return
        void resumeFnRef.current?.()
      }, 50)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [identity, authDenied, log])

  // ===== Connection Changes =====
  const prevConnected = useRef(connected)
  useEffect(() => {
    if (prevConnected.current && !connected && mountedRef.current) {
      mountedRef.current = false
      setComponentId(null)
      onDisconnect?.()
    }
    // Conexão nova, tentativa nova. Recusa por falta de login espera o login.
    if (prevConnected.current && !connected && !authDenied) setMountFailed(false)
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    if (!prevConnected.current && connected) {
      onConnect?.()
      if (wantedRef.current && !mountedRef.current && !mountingRef.current) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          if (!hookAliveRef.current) return
          void resume()
        }, 100)
      }
    }
    prevConnected.current = connected
    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer)
    }
  }, [connected, resume, componentName, onConnect, onDisconnect, authDenied])

  // ===== Room Manager =====
  const roomManager = useMemo(() => {
    if (roomManagerRef.current) {
      roomManagerRef.current.setDefaultRoom(room)
      roomManagerRef.current.setComponentId(componentId)
      return roomManagerRef.current
    }

    const manager = new RoomManager<TRoomState, TRoomEvents>({
      componentId,
      defaultRoom: room,
      sendMessage,
      sendMessageAndWait,
      sendWrite: sendRoomWrite,
      onMessage: (handler) => {
        roomMessageHandlers.current.add(handler)
        return () => {
          roomMessageHandlers.current.delete(handler)
        }
      },
      onBinaryMessage: (handler) => {
        // O id já vale no render, mas o JSON só chega depois do registro: receber os quadros antes
        // dele inverteria a ordem. Recusados aqui, a conexão os guarda junto com o JSON.
        return registerRoomBinaryHandler((frame) =>
          registeredIdRef.current !== null && registeredIdRef.current === lastComponentIdRef.current
            ? handler(frame)
            : false,
        )
      },
      onPresence: () => {
        if (hookAliveRef.current) setLocalVersion((v) => v + 1)
      },
    })

    roomManagerRef.current = manager
    return manager
  }, [componentId, room, sendMessage, sendMessageAndWait, sendRoomWrite, registerRoomBinaryHandler])

  useEffect(() => {
    roomManagerRef.current?.setComponentId(componentId)
  }, [componentId])

  // ===== Room Manager Subscriptions (survives React Strict Mode remount) =====
  useEffect(() => {
    roomManagerRef.current?.resubscribe()
    return () => {
      roomManagerRef.current?.destroy()
    }
  }, [roomManager])

  // ===== Cleanup =====
  // Defer unmount via microtask/timeout so React Strict Mode's
  // mount → unmount → remount cycle doesn't tear down the server-side
  // component between the two mounts. If the component remounts before
  // the timeout fires, we cancel the pending unmount.
  const pendingUnmountRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    // Remount: cancel any pending unmount.
    if (pendingUnmountRef.current) {
      clearTimeout(pendingUnmountRef.current)
      pendingUnmountRef.current = null
    }
    return () => {
      pendingUnmountRef.current = setTimeout(() => {
        pendingUnmountRef.current = null
        unmount()
      }, 0)
    }
  }, [unmount])

  // ===== Status =====
  const readiness = { connected, rehydrating, loading, error, componentId }
  const getStatus = () => computeStatus(readiness)

  // ===== Proxy =====
  const proxy = useMemo(() => {
    return new Proxy({} as LiveProxyWithBroadcasts<TState, TActions, TBroadcasts, TRoomState, TRoomEvents>, {
      get(_, prop: string | symbol) {
        if (typeof prop === 'symbol') {
          if (prop === Symbol.toStringTag) return 'LiveComponent'
          return undefined
        }

        switch (prop) {
          case '$state':
            return storeRef.current?.getState().state ?? stateData
          case '$connected':
            return connected
          case '$ready':
            return isReady(readiness)
          case '$loading':
            return loading
          case '$error':
            return error
          case '$errorCode':
            return failure?.code ?? null
          case '$status':
            return getStatus()
          case '$componentId':
            return componentId
          case '$dirty':
            return pending.size > 0
          case '$authenticated':
            return wsAuthenticated
          case '$auth':
            return wsAuth
          case '$call':
            return call
          case '$callAndWait':
            return callAndWait
          case '$fire':
            return fire
          case '$mount':
            return mountByHand
          case '$unmount':
            return unmountByHand
          case '$refresh':
            return refresh
          case '$set':
            return setProperty
          case '$field':
            return createFieldBinding
          case '$sync':
            return sync
          case '$onBroadcast':
            return (handler: (event: LiveBroadcastEvent) => void) => {
              broadcastHandlerRef.current = handler
            }
          case '$updateLocal':
            return (updates: Partial<TState>) => {
              const currentState = storeRef.current?.getState().state
              if (currentState) updateState({ ...currentState, ...updates } as TState)
            }
          case '$room':
            return roomManager.createProxy()
          case '$rooms':
            return roomManager.getJoinedRooms()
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
          const field = pending.get(prop as keyof TState)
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
          return (await request(prop, args[0], 10000)).result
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
    stateData,
    connected,
    wsAuthenticated,
    loading,
    error,
    failure,
    componentId,
    call,
    callAndWait,
    fire,
    mountByHand,
    unmountByHand,
    refresh,
    setProperty,
    optimistic,
    pending,
    request,
    createFieldBinding,
    sync,
    localVersion,
    roomManager,
  ])

  return proxy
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
