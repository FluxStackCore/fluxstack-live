// LiveServer real ligado em memória aos clientes (vanilla, React e Vue), para
// testar quedas de conexão sem abrir porta.
import { LiveServer, type LiveServerOptions } from '../packages/core/src/server/LiveServer'
import { LiveComponent } from '../packages/core/src/component/LiveComponent'
import type { LiveComponentClass } from '../packages/core/src/component/types'
import { AuthenticatedContext, ANONYMOUS_CONTEXT } from '../packages/core/src/auth/LiveAuthContext'
import type { LiveAuthContext, LiveAuthProvider } from '../packages/core/src/auth/types'
import type { GenericWebSocket, WebSocketConfig } from '../packages/core/src/transport/types'
import { onTestFinished } from 'vitest'
import { LiveConnection } from '../packages/client/src/connection'
import type { ClientTransport, ClientTransportHandlers } from '../packages/client/src/transports'

export type CounterState = { count: number; tags: Record<string, number> }

export class Counter extends LiveComponent<CounterState> {
  static componentName = 'Counter'
  static defaultState = { count: 0, tags: { a: 1 } }
  static publicActions = ['increment', 'binary'] as const
  increment() {
    return ++this.state.count
  }
  binary(p: { count: number }) {
    this.sendBinaryDelta({ count: p.count }, (d) => new Uint8Array([d.count!]))
  }
}

export class Private extends Counter {
  static componentName = 'Private'
  static auth = { required: true }
}

/** Só a usuária 'ana' monta. */
export class OnlyAna extends Counter {
  static componentName = 'OnlyAna'
  static auth = { authorize: (auth: LiveAuthContext) => auth.session?.id === 'ana' }
}

export class Board extends LiveComponent<CounterState> {
  static componentName = 'Board'
  static singleton = true
  static defaultState = { count: 0, tags: {} }
  static publicActions = ['increment'] as const
  increment() {
    return ++this.state.count
  }
}

/** O que `useLiveChunkedUpload` espera do componente do servidor. */
export class Files extends LiveComponent<{ fileUrl: string; progress: number }> {
  static componentName = 'Files'
  static defaultState = { fileUrl: '', progress: 0 }
  static publicActions = ['startUpload', 'updateProgress', 'completeUpload', 'failUpload', 'reset'] as const
  static upload = true
  startUpload() {}
  updateProgress(p: { progress: number }) {
    this.state.progress = p.progress
  }
  completeUpload(p: { fileUrl: string }) {
    this.state.fileUrl = p.fileUrl
  }
  failUpload() {}
  reset() {}
}

let config: WebSocketConfig
/** Conexões abertas desde o `startMemoryServer`, em ordem. */
export const links: MemoryLink[] = []

/** `extra`: componentes só daquele arquivo de teste. */
export async function startMemoryServer(
  extra: LiveComponentClass[] = [],
  options: Partial<LiveServerOptions> = {},
): Promise<LiveServer> {
  links.length = 0
  const server = new LiveServer({
    transport: {
      registerWebSocket: (c) => {
        config = c
      },
      registerHttpRoutes() {},
    },
    components: [Counter, Private, OnlyAna, Board, Files, ...extra],
    fileUpload: { assembleFile: async (upload) => `/ok/${upload.filename}` },
    stateSignature: { renewInterval: 1 },
    ...options,
  })
  await server.start()
  return server
}

/** Provider que demora; `reply()` decide a resposta de cada tentativa. */
export function slowAuth(reply: () => 'ok' | 'refuse' | 'hang' = () => 'ok'): LiveAuthProvider {
  return {
    name: 'lento',
    async authenticate() {
      const outcome = reply()
      if (outcome === 'hang') return new Promise(() => {})
      await new Promise((r) => setTimeout(r, 20))
      return outcome === 'ok' ? new AuthenticatedContext({ id: 'ana' }) : ANONYMOUS_CONTEXT
    },
  }
}

/** O token é o id do usuário; vazio = logout. */
export const byToken: LiveAuthProvider = {
  name: 'por-token',
  authenticate: async ({ token }) => (token ? new AuthenticatedContext({ id: String(token) }) : null),
}

/** Liga cliente e servidor em memória; `drop()` derruba os dois lados. */
export class MemoryLink implements ClientTransport {
  readonly kind = 'memory'
  isOpen = false
  isConnecting = false
  sent: any[] = []
  /** Vê cada mensagem do servidor logo depois de o cliente processá-la. */
  static afterMessage: ((message: any) => void) | null = null
  private handlers!: ClientTransportHandlers
  private socket!: GenericWebSocket
  open(handlers: ClientTransportHandlers) {
    links.push(this)
    this.handlers = handlers
    this.isConnecting = true
    setTimeout(() => {
      this.isConnecting = false
      this.isOpen = true
      handlers.onOpen()
      this.socket = {
        readyState: 1,
        remoteAddress: '',
        data: undefined,
        send: (d: string | Uint8Array) => {
          const frame = typeof d === 'string' ? d : new Uint8Array(d).buffer
          setTimeout(() => {
            if (!this.isOpen) return
            handlers.onMessage(frame)
            if (typeof frame === 'string') for (const m of [JSON.parse(frame)].flat()) MemoryLink.afterMessage?.(m)
          }, 0)
        },
        close: () => this.drop(),
      } as unknown as GenericWebSocket
      void config.onOpen(this.socket)
    }, 0)
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(JSON.parse(String(data)))
    setTimeout(() => {
      if (this.isOpen) void config.onMessage(this.socket, String(data), false)
    }, 0)
  }
  /** Entrega uma mensagem ao cliente agora, como se viesse do servidor. */
  deliver(message: unknown) {
    this.handlers.onMessage(message instanceof Uint8Array ? message.slice().buffer : JSON.stringify(message))
  }
  drop() {
    if (!this.isOpen) return
    this.isOpen = false
    ;(this.socket as { readyState: number }).readyState = 3
    void config.onClose(this.socket, 1006, '')
    this.handlers.onClose(1006, 'queda')
  }
  /** Como num WebSocket: o que já foi enviado chega antes do fechamento. */
  close() {
    setTimeout(() => this.drop(), 0)
  }
}

export const until = async (cond: () => boolean) => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > 2000) throw new Error('timeout esperando condição')
    await new Promise((r) => setTimeout(r, 2))
  }
}
export const settle = () => new Promise((r) => setTimeout(r, 60))

/** Encurta, só no teste atual, quanto o cliente espera pela resposta do login. */
export function limitAuthWait(ms: number) {
  const limits = LiveConnection as unknown as { AUTH_SETTLE_LIMIT_MS: number }
  const original = limits.AUTH_SETTLE_LIMIT_MS
  limits.AUTH_SETTLE_LIMIT_MS = ms
  onTestFinished(() => {
    limits.AUTH_SETTLE_LIMIT_MS = original
  })
}
