// A conexão que os componentes recebem já no primeiro render.
//
// A de verdade só nasce no efeito do Provider (no servidor, nunca) e pode ser trocada por outra do pool. Os componentes
// seguram esta, que não muda, e ela repassa tudo à que estiver valendo.

import type { HandleConnection, LiveConnection, LiveConnectionState } from '@fluxstack/live/client'
import { LiveError } from '@fluxstack/live/client'

const OFF: LiveConnectionState = {
  connected: false,
  transport: null,
  connecting: false,
  error: null,
  connectionId: null,
  authenticated: false,
  auth: { authenticated: false, session: null },
}

export class ConnectionLink implements HandleConnection {
  private current: LiveConnection | null = null
  /** Sem ela, a última: os componentes avisam o servidor que saíram logo depois de o Provider sair. */
  private last: LiveConnection | null = null
  private unfollow: (() => void) | null = null
  private readonly listeners = new Set<(state: LiveConnectionState) => void>()
  private readonly roomFrames = new Map<
    Parameters<HandleConnection['registerRoomBinaryHandler']>[0],
    (() => void) | null
  >()

  attach(connection: LiveConnection): void {
    this.detach()
    this.current = this.last = connection
    for (const handler of this.roomFrames.keys())
      this.roomFrames.set(handler, connection.registerRoomBinaryHandler(handler))
    const tell = (state: LiveConnectionState) => {
      for (const listener of [...this.listeners]) listener(state)
    }
    this.unfollow = connection.onStateChange(tell)
    // Uma conexão do pool pode já estar aberta.
    tell(connection.state)
  }

  /** Sem avisar ninguém: o Provider e os componentes saem juntos, e os do servidor ainda estão vivos. */
  detach(): void {
    this.unfollow?.()
    this.unfollow = null
    for (const [handler, off] of this.roomFrames) {
      off?.()
      this.roomFrames.set(handler, null)
    }
    this.current = null
  }

  get state(): LiveConnectionState {
    return this.current?.state ?? OFF
  }

  onStateChange(listener: (state: LiveConnectionState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  sendMessage: HandleConnection['sendMessage'] = async (message) => {
    if (!this.last) throw new LiveError('NOT_CONNECTED', 'Not connected')
    return this.last.sendMessage(message)
  }

  sendMessageAndWait: HandleConnection['sendMessageAndWait'] = async (message, timeout) => {
    if (!this.current) throw new LiveError('NOT_CONNECTED', 'Not connected')
    return this.current.sendMessageAndWait(message, timeout)
  }

  sendRoomWrite: HandleConnection['sendRoomWrite'] = (message) => this.current?.sendRoomWrite(message) ?? false

  registerComponent: HandleConnection['registerComponent'] = (id, callback) =>
    this.current?.registerComponent(id, callback) ?? (() => {})

  registerBinaryHandler: HandleConnection['registerBinaryHandler'] = (id, callback) =>
    this.current?.registerBinaryHandler(id, callback) ?? (() => {})

  registerRoomBinaryHandler: HandleConnection['registerRoomBinaryHandler'] = (handler) => {
    this.roomFrames.set(handler, this.current?.registerRoomBinaryHandler(handler) ?? null)
    return () => {
      this.roomFrames.get(handler)?.()
      this.roomFrames.delete(handler)
    }
  }

  whenAuthSettled: HandleConnection['whenAuthSettled'] = async () => this.current?.whenAuthSettled()

  getTransport: HandleConnection['getTransport'] = () => this.current?.getTransport() ?? null
}
