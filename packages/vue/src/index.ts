// @fluxstack/live/vue - Vue 3 bindings for Live Components
//
// Usage:
//   // In App.vue (setup)
//   import { provideLiveConnection } from '@fluxstack/live/vue'
//   provideLiveConnection({ url: 'ws://localhost:3000/api/live/ws' })
//
//   // In any child component
//   import { useLive } from '@fluxstack/live/vue'
//   const { state, call, connected, error } = useLive('Counter', { count: 0 })
//   // state.count is reactive
//   // call('increment') triggers a server action

import {
  ref,
  reactive,
  readonly,
  isRef,
  unref,
  watch,
  shallowRef,
  inject,
  provide,
  onMounted,
  onUnmounted,
  type InjectionKey,
  type Ref,
  type DeepReadonly,
} from 'vue'

import { LiveComponentHandle, LiveConnection, savedState } from '@fluxstack/live/client'
import type {
  LiveConnectionOptions,
  LiveConnectionState,
  LiveAuthSource,
  ClientTransportKind,
  InferRoomEvents,
  InferRoomPresence,
  InferRoomState,
  RoomHandle,
} from '@fluxstack/live/client'

import type { ActionCallArgs, ActionCallResult, AnyLiveErrorCode, ClientActions, SignedState } from '@fluxstack/live'

// ===== Connection Provider (equivalent to React Context) =====

export interface LiveConnectionContext {
  connection: LiveConnection
  connected: Ref<boolean>
  connecting: Ref<boolean>
  error: Ref<string | null>
  connectionId: Ref<string | null>
  authenticated: Ref<boolean>
  /** Transporte que abriu por último ('websocket' | 'sse' | 'http' | custom) — null antes da 1ª conexão */
  transport: Ref<ClientTransportKind | null>
  reconnect: () => void
  authenticate: (credentials: LiveAuthSource) => Promise<boolean>
}

const LIVE_CONNECTION_KEY: InjectionKey<LiveConnectionContext> = Symbol('fluxstack-live-connection')

export interface ProvideLiveConnectionOptions extends Omit<LiveConnectionOptions, 'auth'> {
  /**
   * Credenciais, ou uma função chamada a cada conexão (login de uso único, token que vence).
   * Num `ref`/`computed`, uma mudança troca o usuário da conexão aberta, sem reconectar.
   */
  auth?: LiveAuthSource | Ref<LiveAuthSource | undefined> | undefined
}

/**
 * Provide a LiveConnection to all child components.
 * Call this in your root component's setup().
 *
 * @example
 * ```vue
 * <script setup>
 * import { provideLiveConnection } from '@fluxstack/live/vue'
 * provideLiveConnection({ url: 'ws://localhost:3000/api/live/ws' })
 * </script>
 * ```
 */
export function provideLiveConnection(options: ProvideLiveConnectionOptions = {}): LiveConnectionContext {
  const connected = ref(false)
  const connecting = ref(false)
  const error = ref<string | null>(null)
  const connectionId = ref<string | null>(null)
  const authenticated = ref(false)
  const transport = ref<ClientTransportKind | null>(null)

  const connection = new LiveConnection({
    ...options,
    auth: unref(options.auth),
    autoConnect: false,
  })
  if (isRef(options.auth)) {
    // Pelo conteúdo: um `computed` que recria o mesmo objeto não refaz o login.
    const identity = (auth: LiveAuthSource | undefined) => (typeof auth === 'function' ? auth : JSON.stringify(auth))
    watch(options.auth, (auth, previous) => {
      if (identity(auth) !== identity(previous)) void connection.setAuth(auth)
    })
  }

  const unsub = connection.onStateChange((state: LiveConnectionState) => {
    connected.value = state.connected
    connecting.value = state.connecting
    error.value = state.error
    connectionId.value = state.connectionId
    authenticated.value = state.authenticated
    transport.value = state.transport
  })

  // No onMounted, que não roda no servidor: conectar no setup abriria (e vazaria)
  // uma conexão a cada render de SSR, e a hidratação já começaria "conectando".
  if (options.autoConnect !== false) {
    onMounted(() => connection.connect())
  }

  // Cleanup on unmount
  onUnmounted(() => {
    unsub()
    connection.destroy()
  })

  const ctx: LiveConnectionContext = {
    connection,
    connected: readonly(connected) as Ref<boolean>,
    connecting: readonly(connecting) as Ref<boolean>,
    error: readonly(error) as Ref<string | null>,
    connectionId: readonly(connectionId) as Ref<string | null>,
    authenticated: readonly(authenticated) as Ref<boolean>,
    transport: readonly(transport) as Ref<ClientTransportKind | null>,
    reconnect: () => connection.reconnect(),
    authenticate: (credentials) => connection.authenticate(credentials),
  }

  provide(LIVE_CONNECTION_KEY, ctx)
  return ctx
}

/**
 * Access the LiveConnection context from a child component.
 *
 * @example
 * ```vue
 * <script setup>
 * import { useLiveConnection } from '@fluxstack/live/vue'
 * const { connected, error, reconnect } = useLiveConnection()
 * </script>
 * ```
 */
export function useLiveConnection(): LiveConnectionContext {
  const ctx = inject(LIVE_CONNECTION_KEY)
  if (!ctx) {
    throw new Error('useLiveConnection() requires provideLiveConnection() in a parent component.')
  }
  return ctx
}

// ===== useLiveComponent =====

export interface UseLiveComponentOptions {
  /** Room to join on mount */
  room?: string
  /** User ID for component isolation */
  userId?: string
  /** Auto-mount when connected. Default: true */
  autoMount?: boolean
  /** Enable debug logging. Default: false */
  debug?: boolean
  /**
   * Re-hidratação de estado (padrão `true`, igual ao React). Guarda o `signedState`
   * mais recente (mount, `STATE_REHYDRATED`, renovação `STATE_SIGNATURE`) e, numa
   * reconexão, envia `COMPONENT_REHYDRATE` para continuar do estado atual em vez de
   * remontar do zero; se o servidor recusar, cai para o mount normal. Também persiste
   * em `localStorage` (mesma chave/TTL do React) para re-hidratar depois de um reload.
   * `false` = toda (re)conexão monta do zero e nada é gravado.
   */
  persistState?: boolean
  /**
   * Identidade do estado salvo no navegador. Por padrão entram o componente, a
   * sala, o usuário e o estado inicial. Defina quando o estado inicial muda a
   * cada carga (valor aleatório, data) ou para separar componentes idênticos.
   */
  persistKey?: string
  /** Chamado depois de uma re-hidratação aceita pelo servidor. */
  onRehydrate?: () => void
}

/** `call` por nome: tipado quando as actions são conhecidas; senão, o nome é uma string livre. */
export type LiveCall<TActions> = [keyof TActions] extends [never]
  ? <R = unknown>(action: string, payload?: unknown) => Promise<R>
  : <K extends keyof TActions & string>(
      action: K,
      ...args: ActionCallArgs<TActions, K>
    ) => Promise<ActionCallResult<TActions, K>>

/** `TClass`: classe do servidor (`typeof Counter`), só para tipar `call`. */
export interface UseLiveComponentReturn<TState extends object, TClass = unknown> {
  /** Reactive component state (read-only). Use in templates directly: `state.count` */
  state: DeepReadonly<TState>
  /** Whether the component is mounted on the server */
  mounted: Ref<boolean>
  /** Whether the component is currently mounting */
  mounting: Ref<boolean>
  /** Re-hidratação (`COMPONENT_REHYDRATE`) em andamento */
  rehydrating: Ref<boolean>
  /** Whether connected to the WebSocket server */
  connected: Ref<boolean>
  /** Last error message */
  error: Ref<string | null>
  /** Server-assigned component ID */
  componentId: Ref<string | null>
  /** signedState mais recente recebido do servidor (o que a re-hidratação reenvia) */
  signedState: Ref<SignedState | null>
  /** Código do erro em `error` (ex.: `'AUTH_DENIED'`). Decida por ele, não pelo texto. */
  errorCode: Ref<AnyLiveErrorCode | null>
  /** Call a server action */
  call: LiveCall<ClientActions<TClass>>
  /**
   * A room this component is in. `presence` is reactive (state and events are not: use `on()`).
   * Pass the LiveRoom class as the type: `room<ChatRoom>('chat:lobby').presence`.
   */
  room: <T = Record<string, unknown>>(
    roomId: string,
  ) => RoomHandle<InferRoomState<T>, InferRoomEvents<T>, InferRoomPresence<T>>
  /** Manually mount the component */
  mount: () => Promise<void>
  /** Unmount the component */
  unmount: () => Promise<void>
}

/**
 * Composable to use a Live Component in a Vue component.
 * Returns reactive state that auto-syncs with the server.
 *
 * @example
 * ```vue
 * <script setup>
 * import { useLive } from '@fluxstack/live/vue'
 *
 * const { state, call, connected, error } = useLive('Counter', {
 *   count: 0,
 *   lastAction: null,
 * })
 * </script>
 *
 * <template>
 *   <p>{{ state.count }}</p>
 *   <button @click="call('increment')">+</button>
 *   <button @click="call('decrement')">-</button>
 *   <button @click="call('reset')">Reset</button>
 *   <p v-if="error">{{ error }}</p>
 * </template>
 * ```
 */
export function useLiveComponent<TState extends object, TClass = unknown>(
  componentName: string,
  initialState: TState,
  options: UseLiveComponentOptions = {},
): UseLiveComponentReturn<TState, TClass> {
  const { room, userId, autoMount, debug, persistState = true, persistKey, onRehydrate } = options
  const { connection, connected } = useLiveConnection()

  const state = reactive<TState>({ ...initialState }) as TState
  const mounted = ref(false)
  const mounting = ref(false)
  const rehydrating = ref(false)
  const error = ref<string | null>(null)
  const errorCode = ref<AnyLiveErrorCode | null>(null)
  const componentId = ref<string | null>(null)
  const signedState = shallowRef<SignedState | null>(null)
  /** Lida e alterada junto com a presença das salas: é o que a torna reativa. */
  const presenceVersion = ref(0)
  /** O mesmo, para `state` e `joined` das salas. */
  const roomStateVersion = ref(0)

  const handle = new LiveComponentHandle<TState>(
    connection,
    componentName,
    { initialState, room, userId, autoMount, debug },
    {
      state,
      saved: persistState
        ? (room) => savedState({ component: componentName, room, userId, props: initialState, persistKey })
        : null,
      onChange() {
        mounted.value = handle.mounted
        mounting.value = handle.mounting && !handle.rehydrating
        rehydrating.value = handle.rehydrating
        error.value = handle.error
        errorCode.value = handle.errorCode
        componentId.value = handle.componentId
        signedState.value = handle.signedState
      },
      onRehydrate,
      onPresence: () => {
        presenceVersion.value++
      },
      onPresenceRead: () => void presenceVersion.value,
      onState: () => {
        roomStateVersion.value++
      },
      onStateRead: () => void roomStateVersion.value,
    },
  )

  // No onMounted, que não roda no servidor: lá não há o que montar.
  onMounted(() => handle.start())
  onUnmounted(() => handle.destroy())

  return {
    state: readonly(state) as DeepReadonly<TState>,
    mounted: readonly(mounted) as Ref<boolean>,
    mounting: readonly(mounting) as Ref<boolean>,
    rehydrating: readonly(rehydrating) as Ref<boolean>,
    connected,
    error: readonly(error) as Ref<string | null>,
    errorCode: readonly(errorCode) as Ref<AnyLiveErrorCode | null>,
    componentId: readonly(componentId) as Ref<string | null>,
    signedState: readonly(signedState) as Ref<SignedState | null>,
    // A conferência de nome e payload é do compilador; em execução é a mesma função.
    call: ((action: string, payload?: unknown) => handle.call(action, payload)) as LiveCall<ClientActions<TClass>>,
    room: (roomId) => handle.room(roomId),
    mount: () => handle.mount(),
    unmount: () => handle.unmount(),
  }
}

// Short alias (preferred) - same function, easier to remember
export { useLiveComponent as useLive }

// Re-export client types for convenience
export type {
  LiveConnectionOptions,
  LiveAuthOptions,
  LiveAuthSource,
  LiveErrorCode,
  AnyLiveErrorCode,
} from '@fluxstack/live/client'

export type { RoomHandle, RoomPerson } from '@fluxstack/live/client'

// Erros com código
export { LiveError, isLiveError } from '@fluxstack/live/client'
