'use client'
// @fluxstack/live/react - LiveComponentsProvider
//
// React context provider wrapping LiveConnection for use by hooks.
// SSR-safe: connection is created in useEffect (client-only), not during render.
//
// 'use client': marca este módulo como client boundary. Necessário para RSC —
// usa createContext/hooks que não existem no ambiente react-server. Sem isto,
// importar o Provider (mesmo indiretamente) num server component quebra com
// "createContext is not a function".

import type React from 'react'
import { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react'
import type {
  LiveAuthSource,
  LiveConnection,
  LiveConnectionOptions,
  LiveClientAuth,
  LiveOutgoingMessage,
  RoomManagerOptions,
} from '@fluxstack/live/client'
import { LiveError } from '@fluxstack/live/client'
import type { WebSocketResponse } from '@fluxstack/live'
import { acquire as poolAcquire, poolKey, rekey, releaseConnection } from './connectionPool'

export interface LiveComponentsContextValue {
  connected: boolean
  connecting: boolean
  error: string | null
  connectionId: string | null
  authenticated: boolean
  /** Transporte em uso ('websocket' | 'sse' | custom) — null quando desconectado */
  transport: string | null
  /** Auth context with session data from the server */
  $auth: LiveClientAuth
  sendMessage: (message: LiveOutgoingMessage) => Promise<void>
  sendMessageAndWait: (message: LiveOutgoingMessage, timeout?: number) => Promise<WebSocketResponse>
  sendBinaryAndWait: (data: ArrayBuffer, requestId: string, timeout?: number) => Promise<WebSocketResponse>
  registerComponent: (componentId: string, callback: (message: WebSocketResponse) => void) => () => void
  registerBinaryHandler: (componentId: string, callback: (payload: Uint8Array) => void) => () => void
  registerRoomBinaryHandler: (callback: (frame: Uint8Array) => void) => () => void
  unregisterComponent: (componentId: string) => void
  /** Manually initiate the WebSocket connection (useful with autoConnect: false) */
  connect: () => void
  /** Disconnect and reconnect the WebSocket */
  reconnect: () => void
  /** Disconnect the WebSocket */
  disconnect: () => void
  authenticate: (credentials: LiveAuthSource) => Promise<boolean>
  /**
   * @internal Espera o login automático da conexão atual (com prazo). `false` se ela caiu
   * ou foi trocada durante a espera.
   */
  whenAuthSettled?: () => Promise<boolean>
  getWebSocket: () => WebSocket | null
  /** @internal Ver `LiveConnection.sendRoomWrite`. */
  sendRoomWrite?: RoomManagerOptions['sendWrite']
}

const LiveComponentsContext = createContext<LiveComponentsContextValue | null>(null)

/**
 * Só `auth` acompanha mudanças: a conexão troca de usuário sem reconectar. Uma função em `auth`
 * é chamada a cada conexão; trocá-la por outra função não refaz o login. As outras opções valem
 * as do primeiro render.
 */
export interface LiveComponentsProviderProps extends Omit<LiveConnectionOptions, 'autoConnect'> {
  children: React.ReactNode
  autoConnect?: boolean
}

export function LiveComponentsProvider({
  children,
  url,
  auth,
  transport = 'websocket',
  sseUrl,
  httpUrl,
  autoConnect = true,
  reconnectInterval = 1000,
  // undefined = infinito (padrão do LiveConnection). Antes era 5 aqui, o que
  // contrariava o comportamento documentado de reconexão infinita.
  maxReconnectAttempts,
  heartbeatInterval = 30000,
  debug = false,
  http1TabLimit,
}: LiveComponentsProviderProps) {
  const connectionRef = useRef<import('@fluxstack/live/client').LiveConnection | null>(null)
  // Depois do unmount, a conexão devolvida ao pool. Os componentes avisam o servidor
  // que saíram logo depois do provider, e outra página pode reaproveitar a conexão:
  // sem este envio eles ficariam lá (e nas salas) até ela fechar.
  const releasedConnRef = useRef<import('@fluxstack/live/client').LiveConnection | null>(null)
  // Pending registrations captured before the async LiveConnection import resolves.
  // Drained once connectionRef.current is set. Without this, any handler
  // registered synchronously in a child useEffect during the first render gets
  // silently dropped (the early-return `() => {}` stub), and frames arriving
  // later go nowhere — which manifests as "chat handler never fires".
  const pendingRoomBinaryHandlersRef = useRef<Set<(frame: Uint8Array) => void>>(new Set())
  const pendingRoomBinaryUnsubsRef = useRef<Map<(frame: Uint8Array) => void, () => void>>(new Map())

  const [connected, setConnected] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [connectionId, setConnectionId] = useState<string | null>(null)
  const [authenticated, setAuthenticated] = useState(false)
  const [activeTransport, setActiveTransport] = useState<string | null>(null)
  const [$auth, set$auth] = useState<LiveClientAuth>({ authenticated: false, session: null })

  // Uma função nova a cada render é a mesma origem para este Provider, mas não para os outros: quando ela muda, a
  // conexão passa a ser só daqui.
  const authSourceRef = useRef<{ first: unknown; source: () => undefined } | null>(null)
  let keyAuth = auth
  if (typeof auth !== 'function') authSourceRef.current = null
  else {
    const known = (authSourceRef.current ??= { first: auth, source: () => undefined })
    if (known.first !== auth) known.first = undefined
    if (known.first === undefined) keyAuth = known.source
  }
  const currentKey = poolKey({ url, auth: keyAuth, transport, sseUrl, httpUrl })
  const authRef = useRef({ key: currentKey, auth })
  authRef.current = { key: currentKey, auth }
  /** Sempre a função do último render, sem prender a conexão à do primeiro. */
  const latestAuth = (): LiveAuthSource | undefined => {
    const { auth } = authRef.current
    if (typeof auth !== 'function') return auth
    return () => {
      const { auth: current } = authRef.current
      return typeof current === 'function' ? current() : current
    }
  }
  /** Chamadas a `authenticate()` feitas antes de a conexão existir. */
  const awaitingConnRef = useRef<((conn: LiveConnection) => void)[]>([])
  /** Credenciais já entregues à conexão. */
  const appliedKeyRef = useRef(currentKey)
  const appliedFunctionRef = useRef(typeof auth === 'function')

  // Create connection in useEffect — SSR-safe (useEffect is skipped on the server)
  useEffect(() => {
    // `cancelled` guards the async import: if the effect cleanup runs before
    // the dynamic import resolves (React Strict Mode double-invoke, or fast
    // unmount), we must not create the connection at all. Otherwise the
    // unmount's disconnect() runs against a null ref and leaks the socket.
    let cancelled = false
    let localConn: import('@fluxstack/live/client').LiveConnection | null = null
    let localUnsub: (() => void) | null = null
    let localLoadCleanup: (() => void) | null = null

    import('@fluxstack/live/client').then(({ LiveConnection }) => {
      if (cancelled) return
      // As credenciais podem ter mudado durante o import.
      const { key } = authRef.current
      appliedKeyRef.current = key
      appliedFunctionRef.current = typeof authRef.current.auth === 'function'

      // Pool the connection so React StrictMode's mount → unmount → remount
      // cycle reuses the same socket instead of opening two simultaneous
      // handshakes (#34). The pool keeps the connection alive for a short
      // grace window after release(), which covers StrictMode's sequential
      // remount.
      const conn = poolAcquire(
        key,
        () =>
          new LiveConnection({
            url,
            auth: latestAuth(),
            transport,
            sseUrl,
            httpUrl,
            autoConnect: false,
            reconnectInterval,
            maxReconnectAttempts,
            heartbeatInterval,
            debug,
            http1TabLimit,
          }),
      )

      localConn = conn
      connectionRef.current = conn
      for (const resolve of awaitingConnRef.current.splice(0)) resolve(conn)

      // Drain any handlers registered before the connection existed.
      // Each pending handler is subscribed now and its real unsub stored so
      // a future call to the stub unsub performs the actual cleanup.
      for (const handler of pendingRoomBinaryHandlersRef.current) {
        const realUnsub = conn.registerRoomBinaryHandler(handler)
        pendingRoomBinaryUnsubsRef.current.set(handler, realUnsub)
      }

      const applyState = (state: typeof conn.state) => {
        setConnected(state.connected)
        setConnecting(state.connecting)
        setError(state.error)
        setConnectionId(state.connectionId)
        setAuthenticated(state.authenticated)
        setActiveTransport(state.connected ? state.transport : null)
        set$auth(state.auth)
      }
      localUnsub = conn.onStateChange(applyState)
      // Sincroniza o estado ATUAL imediatamente: ao adquirir uma conexão do pool
      // que JÁ está conectada (ex: troca de página com keep-alive), onStateChange
      // só dispara em mudanças futuras — sem isto o novo Provider ficaria preso
      // em "Offline" mesmo com a conexão ativa.
      applyState(conn.state)

      if (autoConnect) {
        // Wait for DOM to be fully loaded before connecting.
        // This prevents the WS handshake from competing with
        // initial resource loading (scripts, styles, images).
        // Calling connect() on an already-connected pooled connection is a
        // no-op (LiveConnection guards readyState), so this is safe to run
        // for every acquire().
        if (typeof document !== 'undefined' && document.readyState === 'complete') {
          conn.connect()
        } else if (typeof window !== 'undefined') {
          const onReady = () => conn.connect()
          window.addEventListener('load', onReady, { once: true })
          localLoadCleanup = () => window.removeEventListener('load', onReady)
        } else {
          conn.connect()
        }
      }
    })

    return () => {
      cancelled = true
      if (localUnsub) localUnsub()
      if (localLoadCleanup) localLoadCleanup()
      // Release the pooled connection. The pool handles the actual
      // disconnect after a short grace window — see connectionPool.ts.
      if (localConn) releaseConnection(localConn)
      releasedConnRef.current = localConn
      if (connectionRef.current === localConn) connectionRef.current = null
    }
  }, [])

  // Token que chega depois, muda ou some: a mesma conexão troca de usuário, sem reconectar.
  useEffect(() => {
    const conn = connectionRef.current
    if (!conn || appliedKeyRef.current === currentKey) return
    appliedKeyRef.current = currentKey
    const sameSource = appliedFunctionRef.current && typeof auth === 'function'
    appliedFunctionRef.current = typeof auth === 'function'
    // Outra função não faz login de novo: ela vale na próxima conexão.
    if (rekey(conn, currentKey) && !sameSource) void conn.setAuth(latestAuth())
  }, [currentKey])

  // Helper to get current connection (may be null during SSR or before useEffect runs)
  const getConn = () => connectionRef.current

  const sendMessage = useCallback(async (message: LiveOutgoingMessage) => {
    const conn = getConn() ?? releasedConnRef.current
    if (!conn) throw new LiveError('NOT_CONNECTED', 'Not connected')
    return conn.sendMessage(message)
  }, [])

  const sendMessageAndWait = useCallback(async (message: LiveOutgoingMessage, timeout?: number) => {
    const conn = getConn()
    if (!conn) throw new LiveError('NOT_CONNECTED', 'Not connected')
    return conn.sendMessageAndWait(message, timeout)
  }, [])

  const sendBinaryAndWait = useCallback(async (data: ArrayBuffer, requestId: string, timeout?: number) => {
    const conn = getConn()
    if (!conn) throw new LiveError('NOT_CONNECTED', 'Not connected')
    return conn.sendBinaryAndWait(data, requestId, timeout)
  }, [])

  const registerComponent = useCallback((componentId: string, callback: (message: WebSocketResponse) => void) => {
    const conn = getConn()
    if (!conn) return () => {}
    return conn.registerComponent(componentId, callback)
  }, [])

  const registerBinaryHandler = useCallback((componentId: string, callback: (payload: Uint8Array) => void) => {
    const conn = getConn()
    if (!conn) return () => {}
    return conn.registerBinaryHandler(componentId, callback)
  }, [])

  const registerRoomBinaryHandler = useCallback((callback: (frame: Uint8Array) => void) => {
    const conn = getConn()
    if (conn) return conn.registerRoomBinaryHandler(callback)
    // Connection not yet created (async dynamic import pending). Queue the
    // handler so it gets subscribed once the connection is available, and
    // return an unsub that handles both the queued and post-drain states.
    pendingRoomBinaryHandlersRef.current.add(callback)
    return () => {
      pendingRoomBinaryHandlersRef.current.delete(callback)
      const realUnsub = pendingRoomBinaryUnsubsRef.current.get(callback)
      if (realUnsub) {
        realUnsub()
        pendingRoomBinaryUnsubsRef.current.delete(callback)
      }
    }
  }, [])

  const unregisterComponent = useCallback((componentId: string) => {
    const conn = getConn()
    if (conn) conn.unregisterComponent(componentId)
  }, [])

  const connect = useCallback(() => {
    const conn = getConn()
    if (conn) conn.connect()
  }, [])

  const disconnect = useCallback(() => {
    const conn = getConn()
    if (conn) conn.disconnect()
  }, [])

  const reconnect = useCallback(() => {
    const conn = getConn()
    if (conn) conn.reconnect()
  }, [])

  const authenticate = useCallback(async (credentials: LiveAuthSource) => {
    let conn = getConn()
    if (!conn) {
      // Já saiu da página; senão, os efeitos dos filhos rodam antes de a conexão ser criada.
      if (releasedConnRef.current) return false
      conn = await new Promise<LiveConnection>((resolve) => awaitingConnRef.current.push(resolve))
    }
    return conn.authenticate(credentials)
  }, [])

  const whenAuthSettled = useCallback(async () => {
    const conn = getConn()
    if (!conn) return false
    const transport = conn.getTransport()
    await conn.whenAuthSettled()
    return conn.state.connected && conn.getTransport() === transport
  }, [])

  const getWebSocket = useCallback(() => {
    const conn = getConn()
    return conn?.getWebSocket() ?? null
  }, [])

  const sendRoomWrite = useCallback<NonNullable<RoomManagerOptions['sendWrite']>>(
    (message) => getConn()?.sendRoomWrite(message) ?? false,
    [],
  )

  const value: LiveComponentsContextValue = {
    connected,
    connecting,
    error,
    connectionId,
    authenticated,
    transport: activeTransport,
    $auth,
    sendMessage,
    sendMessageAndWait,
    sendBinaryAndWait,
    registerComponent,
    registerBinaryHandler,
    registerRoomBinaryHandler,
    unregisterComponent,
    connect,
    disconnect,
    reconnect,
    authenticate,
    whenAuthSettled,
    getWebSocket,
    sendRoomWrite,
  }

  return <LiveComponentsContext.Provider value={value}>{children}</LiveComponentsContext.Provider>
}

/**
 * Contexto inerte usado no SSR quando não há Provider. Permite que Live.use()
 * renderize no servidor como placeholder (estado inicial, desconectado, actions
 * no-op) em vez de quebrar — base do "SSR de brinde": o dev escreve Live.use()
 * normal e o componente vira placeholder no server, montando/conectando só no
 * client. NÃO é usado no browser (lá a ausência de Provider continua sendo erro).
 */
const SSR_NOOP_CONTEXT: LiveComponentsContextValue = {
  connected: false,
  connecting: false,
  error: null,
  connectionId: null,
  authenticated: false,
  transport: null,
  $auth: { authenticated: false, session: null },
  sendMessage: async () => {},
  sendMessageAndWait: async () => ({ success: false }) as WebSocketResponse,
  sendBinaryAndWait: async () => ({ success: false }) as WebSocketResponse,
  registerComponent: () => () => {},
  registerBinaryHandler: () => () => {},
  registerRoomBinaryHandler: () => () => {},
  unregisterComponent: () => {},
  connect: () => {},
  reconnect: () => {},
  disconnect: () => {},
  authenticate: async () => false,
  getWebSocket: () => null,
}

/** Hook to access the LiveComponents context */
export function useLiveComponents(): LiveComponentsContextValue {
  const context = useContext(LiveComponentsContext)
  if (!context) {
    // SSR sem Provider: devolve contexto inerte (placeholder), não quebra.
    // No browser, Provider ausente continua sendo erro de programação.
    if (typeof window === 'undefined') return SSR_NOOP_CONTEXT
    throw new Error('useLiveComponents must be used within LiveComponentsProvider')
  }
  return context
}
