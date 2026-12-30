// LiveServer real com sockets falsos: cada cliente entra pelos callbacks do transporte.
import { LiveServer, type LiveServerOptions } from '../../server/LiveServer'
import type { GenericWebSocket, LiveTransport, WebSocketConfig } from '../../transport/types'

export async function startServer(options: Partial<LiveServerOptions> = {}) {
  let config!: WebSocketConfig
  const transport: LiveTransport = {
    registerWebSocket(c) {
      config = c
    },
    registerHttpRoutes() {},
  }
  const server = new LiveServer({ transport, ...options })
  await server.start()

  /** `ordered`: como uma conexão SSE/HTTP. */
  async function connect({ ordered = false } = {}) {
    const received: any[] = []
    const ws = {
      readyState: 1,
      ordered,
      remoteAddress: '127.0.0.1',
      data: undefined,
      send(d: unknown) {
        if (typeof d !== 'string') return
        const parsed = JSON.parse(d)
        received.push(...(Array.isArray(parsed) ? parsed : [parsed]))
      },
      close() {},
    }
    const socket = ws as unknown as GenericWebSocket
    await config.onOpen(socket)
    const send = (msg: object) => Promise.resolve(config.onMessage(socket, JSON.stringify(msg), false))
    return {
      ws: socket,
      received,
      send,
      ofType: (type: string) => received.filter((m) => m.type === type),
      async mount(component: string, props: object = {}): Promise<string> {
        const requestId = `m${received.length}`
        await send({ type: 'COMPONENT_MOUNT', payload: { component, props }, requestId })
        return received.find((m) => m.requestId === requestId).result.componentId
      },
      async call(componentId: string, action: string, payload: unknown = {}) {
        const requestId = `a${received.length}`
        await send({ type: 'CALL_ACTION', componentId, action, payload, expectResponse: true, requestId })
        return received.find((m) => m.requestId === requestId)
      },
      unmount: (componentId: string) => send({ type: 'COMPONENT_UNMOUNT', componentId }),
      async close() {
        ;(ws as { readyState: number }).readyState = 3
        await config.onClose(socket, 1006, '')
      },
    }
  }
  return { server, connect }
}
