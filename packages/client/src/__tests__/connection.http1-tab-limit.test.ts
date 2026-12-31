// #57: em HTTP/1.1 o navegador abre no máximo 6 conexões por site, somando as abas. Cada aba em
// SSE ou long-polling prende uma; a 7ª aba nunca carregava. No máximo 4 ficam com o stream; as
// outras usam WebSocket, que não entra nessa conta.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveConnection, type LiveConnectionOptions } from '../connection'
import type { ClientTransport, ClientTransportHandlers } from '../transports'

const up = new Set<string>()
const opened: string[] = []
/** Derruba a conexão aberta mais recente, como uma queda de rede. */
let dropLast: () => void = () => {}
vi.mock('../transports', async (original) => ({
  ...(await original<typeof import('../transports')>()),
  createClientTransport: (mode: string | (() => ClientTransport)): ClientTransport => {
    if (typeof mode === 'function') return mode()
    return fakeTransport(mode)
  },
}))
function fakeTransport(kind: string): ClientTransport {
  let open = false
  return {
    kind,
    get isOpen() {
      return open
    },
    isConnecting: false,
    open(handlers: ClientTransportHandlers) {
      queueMicrotask(() => {
        if (!up.has(kind)) return handlers.onClose(1006, 'refused')
        open = true
        opened.push(kind)
        dropLast = () => {
          open = false
          handlers.onClose(1006, 'queda')
        }
        handlers.onOpen()
      })
    },
    send() {},
    close() {
      open = false
    },
  }
}

/** Web Locks do navegador, compartilhado por todas as "abas" do teste. */
function fakeLocks() {
  const held = new Set<string>()
  const asked: string[] = []
  return {
    held,
    asked,
    request(name: string, _options: { ifAvailable: boolean }, callback: (lock: object | null) => unknown) {
      asked.push(name)
      if (held.has(name)) return Promise.resolve(callback(null))
      held.add(name)
      return Promise.resolve(callback({ name })).finally(() => held.delete(name))
    },
  }
}

let locks: ReturnType<typeof fakeLocks>
const tabs: LiveConnection[] = []
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** `resources`: protocolo dos arquivos do site que vieram da rede (a página do cache não diz o seu). */
function page(protocol: string, withLocks = true, resources: string[] = []) {
  vi.stubGlobal('performance', {
    getEntriesByType: (type: string) =>
      type === 'navigation'
        ? [{ nextHopProtocol: protocol }]
        : [
            { name: 'https://cdn.outro.test/lib.js', nextHopProtocol: 'h2' },
            ...resources.map((nextHopProtocol, i) => ({ name: `https://site.test/assets/${i}.js`, nextHopProtocol })),
          ],
  })
  vi.stubGlobal('location', { host: 'site.test', hostname: 'site.test', protocol: 'https:' })
  vi.stubGlobal('navigator', withLocks ? { locks } : {})
}
async function openTab(options: LiveConnectionOptions = {}) {
  const tab = new LiveConnection({ url: 'wss://site.test/api/live/ws', transport: ['sse', 'http'], ...options })
  tabs.push(tab)
  await wait(0)
  return tab
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  up.clear()
  up.add('sse').add('http').add('websocket')
  opened.length = 0
  locks = fakeLocks()
})
afterEach(() => {
  for (const tab of tabs.splice(0)) tab.destroy()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('limite de abas em HTTP/1.1', () => {
  it('8 abas: as 4 primeiras ficam em SSE e as outras em WebSocket', async () => {
    page('http/1.1')
    for (let i = 0; i < 8; i++) await openTab()
    expect(tabs.map((tab) => tab.state.transport)).toEqual([
      ...Array<string>(4).fill('sse'),
      ...Array<string>(4).fill('websocket'),
    ])
    expect(tabs.every((tab) => tab.state.connected)).toBe(true)
    expect(locks.held.size).toBe(4)
  })

  it.each([
    ['e nada mais diz o protocolo', []],
    ['e os arquivos do site também', ['', '']],
    ['e um arquivo do site veio por HTTP/1.1', ['', 'http/1.1']],
  ])('página vinda do cache do navegador não diz o protocolo, %s: o limite vale', async (_what, resources) => {
    page('', true, resources)
    for (let i = 0; i < 6; i++) await openTab()
    expect(tabs.map((tab) => tab.state.transport)).toEqual(['sse', 'sse', 'sse', 'sse', 'websocket', 'websocket'])
  })

  it('página vinda do cache, e um arquivo do site veio por HTTP/2: nenhuma vaga é pedida', async () => {
    page('', true, ['', 'h2'])
    for (let i = 0; i < 6; i++) await openTab()
    expect(tabs.map((tab) => tab.state.transport)).toEqual(Array<string>(6).fill('sse'))
    expect(locks.asked).toEqual([])
  })

  it('fechar uma das 4 primeiras libera a vaga para a próxima aba', async () => {
    page('http/1.1')
    for (let i = 0; i < 5; i++) await openTab()
    expect(tabs[4]!.state.transport).toBe('websocket')

    tabs[1]!.destroy()
    await wait(0)
    expect(locks.held.size).toBe(3)
    const next = await openTab()
    expect(next.state.transport).toBe('sse')
    // Quem já estava em WebSocket continua nele.
    expect(tabs[4]!.state.transport).toBe('websocket')
  })

  it('reconnect() solta a vaga e pede de novo', async () => {
    page('http/1.1')
    const first = await openTab()
    for (let i = 0; i < 4; i++) await openTab()
    expect(tabs[4]!.state.transport).toBe('websocket')

    first.reconnect()
    await wait(500)
    expect(first.state).toMatchObject({ connected: true, transport: 'sse' })
    expect(locks.held.size).toBe(4)
    expect((await openTab()).state.transport).toBe('websocket')
  })

  it('queda de rede numa aba com vaga: reconecta em SSE sem pedir a vaga de novo', async () => {
    page('http/1.1')
    await openTab()
    const asked = locks.asked.length
    dropLast()
    await wait(5_000)
    expect(tabs[0]!.state).toMatchObject({ connected: true, transport: 'sse' })
    expect(locks.asked.length).toBe(asked)
    expect(locks.held.size).toBe(1)
  })

  it('sem vaga e com o WebSocket bloqueado: desce para a lista configurada, como hoje', async () => {
    page('http/1.1')
    for (let i = 0; i < 4; i++) await openTab()
    up.delete('websocket')
    const fifth = await openTab()
    await wait(5_000)
    expect(fifth.state).toMatchObject({ connected: true, transport: 'sse' })
  })

  it.each([
    ['página em HTTP/2', () => page('h2'), {}],
    ['página em HTTP/3', () => page('h3'), {}],
    ['navegador sem Web Locks (http:// fora do localhost)', () => page('http/1.1', false), {}],
    ['http1TabLimit: false', () => page('http/1.1'), { http1TabLimit: false }],
    ['servidor Live em outro endereço', () => page('http/1.1'), { url: 'wss://api.outro.test/api/live/ws' }],
    ['fora do navegador', () => {}, {}],
  ])('%s: nenhuma vaga é pedida e todas as abas usam o transporte configurado', async (_what, setup, options) => {
    setup()
    for (let i = 0; i < 6; i++) await openTab(options)
    expect(tabs.map((tab) => tab.state.transport)).toEqual(Array<string>(6).fill('sse'))
    expect(locks.asked).toEqual([])
  })

  it('transporte WebSocket ou fábrica própria: nada muda', async () => {
    page('http/1.1')
    up.add('custom')
    for (let i = 0; i < 6; i++) await openTab({ transport: 'websocket' })
    for (let i = 0; i < 6; i++) await openTab({ transport: () => fakeTransport('custom') })
    expect(locks.asked).toEqual([])
    expect(tabs.slice(6).every((tab) => tab.state.transport === 'custom')).toBe(true)
  })

  it("transporte 'auto' que desce para SSE também conta", async () => {
    page('http/1.1')
    up.delete('websocket')
    for (let i = 0; i < 5; i++) {
      await openTab({ transport: 'auto' })
      await wait(5_000)
    }
    expect(tabs.map((tab) => tab.state.transport)).toEqual(Array<string>(5).fill('sse'))
    expect(locks.held.size).toBe(4)
  })

  it('disconnect() devolve a vaga; connect() pede de novo', async () => {
    page('http/1.1')
    const first = await openTab()
    first.disconnect()
    await wait(0)
    expect(locks.held.size).toBe(0)
    first.connect()
    await wait(0)
    expect(first.state).toMatchObject({ connected: true, transport: 'sse' })
    expect(locks.held.size).toBe(1)
  })

  it('destruída enquanto pedia a vaga: não abre conexão nem fica com a vaga', async () => {
    page('http/1.1')
    const tab = new LiveConnection({ url: 'wss://site.test/api/live/ws', transport: 'sse' })
    tab.destroy()
    await wait(0)
    expect(opened).toEqual([])
    expect(locks.held.size).toBe(0)
  })

  it("'auto' que desceu para SSE e voltou ao WebSocket solta a vaga", async () => {
    page('http/1.1')
    const tab = await openTab({ transport: 'auto' })
    expect(tab.state.transport).toBe('websocket')
    up.delete('websocket')
    dropLast()
    await wait(200_000)
    expect(tab.state.transport).toBe('sse')
    expect(locks.held.size).toBe(1)

    up.add('websocket')
    dropLast()
    await wait(60_000)
    expect(tab.state.transport).toBe('websocket')
    expect(locks.held.size).toBe(0)
  })

  it('disconnect() e connect() seguidos na 4ª aba: continua em SSE', async () => {
    page('http/1.1')
    for (let i = 0; i < 4; i++) await openTab()
    tabs[3]!.disconnect()
    tabs[3]!.connect()
    await wait(50)
    expect(tabs[3]!.state.transport).toBe('sse')
  })

  it('desconectar enquanto pede a vaga não a deixa presa', async () => {
    page('http/1.1')
    const tab = new LiveConnection({ url: 'wss://site.test/api/live/ws', transport: ['sse', 'http'] })
    tabs.push(tab)
    tab.disconnect()
    await wait(50)
    expect(locks.held.size).toBe(0)
    tab.connect()
    await wait(50)
    expect(tab.state.transport).toBe('sse')
    tab.reconnect()
    await wait(500)
    expect(tab.state.transport).toBe('sse')
    expect(locks.held.size).toBe(1)
    tab.destroy()
    await wait(50)
    expect(locks.held.size).toBe(0)
  })

  it('Web Locks que recusa o pedido: conecta como antes', async () => {
    page('http/1.1')
    vi.stubGlobal('navigator', { locks: { request: () => Promise.reject(new Error('SecurityError')) } })
    const tab = await openTab()
    await wait(50)
    expect(tab.state.transport).toBe('sse')
  })

  it('dez quedas seguidas não acumulam vagas', async () => {
    page('http/1.1')
    const tab = await openTab()
    for (let i = 0; i < 10; i++) {
      dropLast()
      await wait(20_000)
    }
    expect(tab.state.transport).toBe('sse')
    expect(locks.held.size).toBe(1)
  })
})
