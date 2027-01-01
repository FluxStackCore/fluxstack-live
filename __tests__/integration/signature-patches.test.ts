// #60: com `stateSignature.renewAsPatch`, a assinatura renovada vai como remendo do texto que o cliente
// já tem. Servidor e cliente de verdade, em memória; os três transportes de rede estão no fim. As telas
// (React, Vue) e o localStorage estão em signature-screens.test.tsx.
import express from 'express'
import http from 'http'
import type { AddressInfo } from 'net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveServer } from '../../packages/core/src/server/LiveServer'
import { SignedPatches } from '../../packages/core/src/security/SignedPatches'
import {
  StateSignatureManager,
  type SignedState,
  type StateSignatureConfig,
} from '../../packages/core/src/security/StateSignature'
import { ExpressTransport } from '../../packages/express/src/index'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveConnection } from '../../packages/client/src/connection'
import { clientMessages, readMountResult, readStateSignature } from '../../packages/client/src/protocol'
import { signatureReader } from '../../packages/client/src/signature'
import { testLive, until, type TestLive, type TestLiveOptions } from '../../packages/client/src/testing'
import {
  Items,
  SharedItems,
  bytesOf,
  makeItems,
  patchesIn,
  random,
  signaturesIn,
  watched,
  type Item,
  type ItemsState,
  type Message,
} from '../signature-fixtures'

const SECRET = 'o-mesmo-segredo-em-todos-os-servidores'
const servers: { close(): Promise<void> }[] = []
const connections: LiveConnection[] = []
afterEach(async () => {
  for (const connection of connections.splice(0)) connection.destroy()
  for (const server of servers.splice(0)) await server.close()
  vi.useRealTimers()
})

async function start(
  signature: StateSignatureConfig = { renewAsPatch: true },
  options: TestLiveOptions = {},
): Promise<TestLive> {
  const live = await testLive({
    components: [Items, SharedItems],
    ...options,
    stateSignature: { secret: SECRET, ...signature },
  })
  servers.push(live)
  return live
}

/** Um navegador: `goTo` diz em que servidor a próxima conexão cai. */
async function browser(first: TestLive, lose?: (m: Message) => boolean) {
  let current = first
  const received: Message[] = []
  const sent: Message[] = []
  const connection = new LiveConnection({
    url: 'ws://live.test/api/live/ws',
    transport: (endpoints) => watched(current.transport(endpoints), received, sent, lose),
    reconnectInterval: 5,
    heartbeatInterval: 60_000,
  })
  connections.push(connection)
  await until(() => connection.state.connectionId, 'a conexão')
  return { connection, received, sent, goTo: (next: TestLive) => void (current = next) }
}
type Browser = Awaited<ReturnType<typeof browser>>

async function open({ connection }: Browser, name = 'Items') {
  const handle = new LiveComponentHandle<ItemsState>(connection, name, { autoMount: false })
  await handle.mount()
  return handle
}
type Handle = Awaited<ReturnType<typeof open>>

const serverState = (live: TestLive, handle: Handle) =>
  JSON.parse(
    JSON.stringify(live.server.registry.getComponent(handle.componentId!)!.getSerializableState()),
  ) as ItemsState
const edit = async (live: TestLive, handle: Handle, i: number) => {
  await handle.call('edit', { id: (i * 37) % handle.state.items.length, text: `editado ${i}` })
  await live.settle()
}
/** Uma edição por renovação, até os remendos começarem. */
async function untilPatches(live: TestLive, handle: Handle, { received }: Browser) {
  for (let i = 0; i < 40; i++) {
    await edit(live, handle, i)
    if (patchesIn(received).length >= 2) return
  }
  throw new Error('os remendos não começaram')
}
/** O que a retomada usaria agora é o estado do servidor, assinado. */
function expectCurrent(live: TestLive, handle: Handle) {
  const signed = handle.signedState!
  const { stateSignature } = live.server
  expect(stateSignature.validateState(signed, { skipNonce: true })).toEqual({ valid: true })
  const { __componentName, __owner, __stateVersion, ...state } = stateSignature.extractData(signed)
  expect(state).toEqual(serverState(live, handle))
}

describe('bytes no fio', () => {
  /** O caso da issue: 1.000 itens, uma edição por renovação, um minuto a uma por segundo. */
  async function minute(signature: StateSignatureConfig) {
    const live = await start(signature)
    const page = await browser(live)
    const handle = await open(page)
    await handle.call('seed', { n: 1000 })
    await live.settle()
    page.received.length = 0
    for (let i = 0; i < 60; i++) await edit(live, handle, i)
    expectCurrent(live, handle)
    return { signatures: signaturesIn(page.received), received: page.received, sent: page.sent }
  }

  it('uma lista de 1.000 itens, 60 edições: menos de um quarto, e menos de 1,5 KB por renovação depois do começo', async () => {
    const before = await minute({})
    const after = await minute({ renewAsPatch: true })
    expect(before.signatures).toHaveLength(60)
    expect(after.signatures).toHaveLength(60)
    expect(bytesOf(before.signatures)).toBeGreaterThan(1_000_000)
    expect(bytesOf(after.signatures)).toBeLessThan(bytesOf(before.signatures) / 4)
    const steady = after.signatures.slice(15)
    expect(patchesIn(steady)).toHaveLength(steady.length)
    for (const message of steady) expect(bytesOf([message])).toBeLessThan(1500)
  })

  it('sem a opção nada muda: nem o que o servidor manda, nem o que o navegador manda', async () => {
    const { signatures, received, sent } = await minute({})
    for (const { payload } of signatures) {
      expect(Object.keys(payload)).toEqual(['signedState'])
      expect(payload.signedState.compressed).toBe(true)
    }
    expect(JSON.stringify(received)).not.toContain('patch')
    expect(new Set(sent.map((m) => m.type))).toEqual(new Set(['PING', 'COMPONENT_MOUNT', 'CALL_ACTION']))
    expect(JSON.stringify(sent)).not.toMatch(/patch/i)
  })

  it('tudo muda a cada renovação: o mesmo que sem a opção, fora a oferta', async () => {
    const run = async (renewAsPatch: boolean) => {
      const live = await start({ renewAsPatch })
      const page = await browser(live)
      const handle = await open(page)
      await handle.call('seed', { n: 300 })
      await live.settle()
      page.received.length = 0
      for (let seed = 1; seed <= 20; seed++) {
        await handle.call('replaceAll', { seed })
        await live.settle()
      }
      expectCurrent(live, handle)
      return bytesOf(signaturesIn(page.received))
    }
    expect(await run(true)).toBeLessThan((await run(false)) * 1.01)
  })
})

describe('o texto remontado', () => {
  it('300 mudanças ao acaso: toda assinatura é válida e é o estado do servidor', () => {
    const { int, text } = random(60)
    const manager = new StateSignatureManager({ secret: SECRET, nonceEnabled: true })
    const patches = new SignedPatches()
    let current: SignedState | null = null
    const reader = signatureReader(() => {
      throw new Error('o remendo não encaixou')
    })
    const state: Record<string, unknown> & { items: Item[] } = { items: makeItems(250), title: '' }
    let used = 0
    for (let version = 1; version <= 300; version++) {
      const at = int(state.items.length)
      const item = state.items[at]!
      const change = int(8)
      if (change === 0) state.items[at] = { ...item, text: text(int(40)) }
      if (change === 1) state.items.splice(at, 1)
      if (change === 2) state.items.splice(at, 0, { id: 1000 + version, user: 'novo', text: text() })
      if (change === 3) state.items.push(state.items.splice(at, 1)[0]!)
      if (change === 4) item.text = item.text.replace('😀', '🎉')
      if (change === 5) state[`campo-${int(5)}`] = int(2) ? null : { texto: text(60), repetido: 'ab'.repeat(300) }
      if (change === 6) state.items = int(8) ? state.items : [...state.items].reverse()
      if (change === 7) state.title = `\ud83d${text(3)}\u2028`
      const signed = manager.signState('c1', state, version, { compress: false, backup: false })
      const renewal = patches.renew('c1', 'ana', signed, () => manager.compressSigned(signed))
      if ('patch' in renewal) used++
      const payload: unknown = JSON.parse(JSON.stringify(renewal))
      reader.read({ type: 'STATE_SIGNATURE', payload }, current, (next) => {
        current = next
        return true
      })
      const kept = current as unknown as SignedState
      expect(kept.version).toBe(version)
      expect(manager.validateState(kept, { skipNonce: true })).toEqual({ valid: true })
      expect(manager.extractData(kept)).toEqual(JSON.parse(JSON.stringify(state)))
    }
    expect(used).toBeGreaterThan(150)
    manager.shutdown()
  })

  it('um emoji trocado por outro que começa igual (a primeira metade é a mesma) não vira o antigo', () => {
    const manager = new StateSignatureManager({ secret: SECRET })
    const patches = new SignedPatches()
    const { int } = random(3)
    const state = { text: Array.from({ length: 3000 }, () => String.fromCodePoint(0x1f600 + int(64))) }
    let current: SignedState | null = null
    let used = 0
    for (let version = 1; version <= 200; version++) {
      const at = int(3000)
      state.text[at] = String.fromCodePoint(0x1f600 + int(64))
      const signed = manager.signState('c1', { text: state.text.join('') }, version, { compress: false, backup: false })
      const renewal = patches.renew('c1', 'ana', signed, () => manager.compressSigned(signed))
      if ('patch' in renewal) used++
      const reader = signatureReader(() => {
        throw new Error('o remendo não encaixou')
      })
      reader.read({ type: 'STATE_SIGNATURE', payload: renewal }, current, (next) => {
        current = next
        return true
      })
      expect(manager.extractData(current!)).toEqual({ text: state.text.join('') })
    }
    expect(used).toBeGreaterThan(150)
    manager.shutdown()
  })

  it('a chave troca no meio da sessão: os remendos seguem e a retomada aceita', () => {
    vi.useFakeTimers()
    const manager = new StateSignatureManager({ secret: SECRET, rotationEnabled: true, rotationInterval: 60_000 })
    const patches = new SignedPatches()
    const state = { items: makeItems(250), title: '' }
    let current: SignedState | null = null
    let version = 0
    const reader = signatureReader(() => {
      throw new Error('o remendo não encaixou')
    })
    const renew = () => {
      state.title = `v${++version}`
      const signed = manager.signState('c1', state, version, { compress: false, backup: false })
      const renewal = patches.renew('c1', 'ana', signed, () => manager.compressSigned(signed))
      reader.read({ type: 'STATE_SIGNATURE', payload: renewal }, current, (next) => {
        current = next
        return true
      })
      return 'patch' in renewal
    }
    while (!renew()) if (version > 40) throw new Error('os remendos não começaram')
    vi.advanceTimersByTime(60_000)
    // A base foi assinada com a chave antiga; o resultado, com a nova.
    expect(renew()).toBe(true)
    for (let rotation = 0; rotation < 2; rotation++) {
      expect(manager.validateState(current!)).toEqual({ valid: true })
      expect(manager.extractData(current!)).toEqual(state)
      vi.advanceTimersByTime(60_000)
    }
    manager.shutdown()
  })

  it('o que muda no lugar, sem ir ao navegador, está na assinatura', async () => {
    const live = await start()
    const page = await browser(live)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    await untilPatches(live, handle, page)
    await handle.call('renameInPlaceToo', { title: 'só no servidor' })
    await live.settle()
    expect(handle.state.items[0]!.text).not.toBe('só no servidor')
    expect(patchesIn(page.received).length).toBeGreaterThan(2)
    expectCurrent(live, handle)
  })
})

describe('voltar', () => {
  it('queda; outro servidor com o mesmo segredo, sem o anterior encerrar; deploy', async () => {
    const one = await start()
    const page = await browser(one)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    await untilPatches(one, handle, page)

    let current = one
    for (const next of [one, await start(), await start({})]) {
      const before = serverState(current, handle)
      const id = handle.componentId
      expect(handle.signedState?.compressed).toBe(current === servers[2])
      page.goTo(next)
      current.drop()
      await until(() => handle.mounted && handle.componentId !== id, 'a volta')
      expect(handle.state).toEqual(before)
      expect(serverState(next, handle)).toEqual(before)
      current = next
      page.received.length = 0
      if (next !== servers[2]) await untilPatches(next, handle, page)
    }
  })

  it('uma assinatura antiga dá o estado de quando foi feita, nunca o de agora', async () => {
    const live = await start()
    const page = await browser(live)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    await untilPatches(live, handle, page)
    await handle.call('rename', { title: 'antes' })
    await live.settle()
    const old = handle.signedState!
    await handle.call('rename', { title: 'segredo novo' })
    await live.settle()
    expect(handle.signedState!.version).toBeGreaterThan(old.version)

    const other = await browser(live)
    await other.connection.sendMessageAndWait(clientMessages.rehydrate('c', { component: 'Items', signedState: old }))
    const resumed = other.received.find((m) => m.type === 'STATE_REHYDRATED')!
    expect(resumed.payload.state.title).toBe('antes')
    expect(JSON.stringify(other.received)).not.toContain('segredo novo')

    // Remontar um texto com outro conteúdo não serve: a assinatura é do texto inteiro.
    const forged = { ...old, data: old.data.replace('"antes"', '"outro"') }
    await expect(
      other.connection.sendMessageAndWait(clientMessages.rehydrate('c', { component: 'Items', signedState: forged })),
    ).rejects.toThrow(/Invalid signature/)
  })

  it.each([
    ['mais nova', 1, 2],
    ['mais antiga', 2, 1],
  ])('stateVersion %s no servidor novo: recusada como hoje, monta do zero', async (_name, before, after) => {
    const at = (stateVersion: number) =>
      class extends Items {
        static stateVersion = stateVersion
      }
    const old = await start(undefined, { components: [at(before)] })
    const page = await browser(old)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    await untilPatches(old, handle, page)
    const id = handle.componentId
    page.goTo(await start(undefined, { components: [at(after)] }))
    old.drop()
    await until(() => handle.mounted && handle.componentId !== id, 'a volta')
    expect(handle.state.items).toEqual([])
    const refused = page.received.find((m) => m.type === 'COMPONENT_REHYDRATED') as { code?: string } | undefined
    expect(refused?.code).toBe('INVALID_STATE')
  })
})

describe('remendo que não chega', () => {
  it('o cliente pede a inteira uma vez, nunca guarda uma errada, e os remendos voltam', async () => {
    const live = await start()
    let lose = false
    const page = await browser(live, (m) => lose && m.type === 'STATE_SIGNATURE' && !!m.payload.patch)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    await untilPatches(live, handle, page)

    lose = true
    await edit(live, handle, 50)
    lose = false
    const stale = handle.signedState!
    expect(live.server.stateSignature.validateState(stale)).toEqual({ valid: true })
    page.sent.length = 0
    page.received.length = 0
    await edit(live, handle, 51)
    expect(page.sent.filter((m) => m.type === 'SIGNATURE_PATCHES').map((m) => m.payload)).toEqual([
      { accept: true, resend: true },
    ])
    // A resposta é a assinatura, não o estado inteiro de novo na tela.
    expect(page.received.some((m) => m.type === 'STATE_UPDATE')).toBe(false)
    expectCurrent(live, handle)

    page.received.length = 0
    await untilPatches(live, handle, page)
    expectCurrent(live, handle)
  })
})

describe('quem não entende remendos', () => {
  /** Um cliente anterior a #60: lê só `signedState` e nunca responde à oferta. */
  async function oldClient(live: TestLive, name = 'Items') {
    const page = await browser(live)
    const mounted = readMountResult(
      await page.connection.sendMessageAndWait(clientMessages.mount('m', { component: name, listOps: true })),
    )!
    let signed: SignedState | null = null
    page.connection.registerComponent(mounted.componentId, (m) => {
      signed = readStateSignature(m) ?? signed
    })
    return { ...page, id: mounted.componentId, signed: () => signed! }
  }

  it('cliente antigo, servidor novo: recebe a inteira, que retoma o estado', async () => {
    const live = await start()
    const old = await oldClient(live)
    const call = (action: string, payload: unknown) =>
      old.connection.sendMessageAndWait(clientMessages.callAction(old.id, action, payload))
    await call('seed', { n: 300 })
    for (let i = 0; i < 12; i++) {
      await call('edit', { id: i, text: `editado ${i}` })
      await live.settle()
    }
    expect(patchesIn(old.received)).toHaveLength(0)
    expect(signaturesIn(old.received).some((m) => m.payload.plain)).toBe(false)
    expect(live.server.registry.signedPatchUsage.components).toBe(0)
    expect(live.server.stateSignature.extractData(old.signed()).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 11, text: 'editado 11' })]),
    )
  })

  it('singleton: um cliente antigo entre os ligados, e todos recebem a inteira; quando ele sai, os remendos começam', async () => {
    const live = await start()
    const page = await browser(live)
    const handle = await open(page, 'SharedItems')
    await handle.call('seed', { n: 300 })
    await untilPatches(live, handle, page)

    const old = await oldClient(live, 'SharedItems')
    page.received.length = 0
    for (let i = 0; i < 12; i++) await edit(live, handle, i)
    expect(patchesIn(page.received)).toHaveLength(0)
    expect(old.signed()).toEqual(handle.signedState)
    // Quem já aceitou não responde de novo a cada renovação.
    expect(page.sent.filter((m) => m.type === 'SIGNATURE_PATCHES')).toHaveLength(1)

    old.connection.destroy()
    await until(() => live.server.registry.getStats().singletons.SharedItems?.connections === 1, 'o antigo sair')
    await untilPatches(live, handle, page)
    expectCurrent(live, handle)
  })

  it('singleton: quem entra no meio dos remendos tem a sua, e os outros seguem certos', async () => {
    const live = await start()
    const a = await browser(live)
    const one = await open(a, 'SharedItems')
    await one.call('seed', { n: 300 })
    await untilPatches(live, one, a)
    const b = await browser(live)
    const two = await open(b, 'SharedItems')
    await edit(live, one, 3)
    expectCurrent(live, one)
    expectCurrent(live, two)
    a.received.length = 0
    await untilPatches(live, one, a)
    expect(patchesIn(b.received).length).toBeGreaterThan(0)
    expectCurrent(live, one)
    expectCurrent(live, two)
    expect(live.server.registry.signedPatchUsage.components).toBe(1)
    // O servidor soube que as bases mudaram: nenhum remendo saiu sobre um texto que alguém não tem.
    for (const { sent } of [a, b]) {
      expect(sent.filter((m) => m.type === 'SIGNATURE_PATCHES').some((m) => m.payload.resend)).toBe(false)
    }
  })

  it('estado cifrado: a mensagem de sempre, e retoma', async () => {
    const live = await start({ renewAsPatch: true, encryptionEnabled: true })
    const page = await browser(live)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    for (let i = 0; i < 12; i++) await edit(live, handle, i)
    for (const { payload } of signaturesIn(page.received)) {
      expect(Object.keys(payload)).toEqual(['signedState'])
      expect(payload.signedState.encrypted).toBe(true)
    }
    expectCurrent(live, handle)
    const id = handle.componentId
    live.drop()
    await until(() => handle.mounted && handle.componentId !== id, 'a volta')
    expect(handle.state.items[(11 * 37) % 300]!.text).toBe('editado 11')
  })
})

describe('o que o navegador manda não escolhe o que é assinado', () => {
  it('SIGNATURE_PATCHES: só para o próprio componente, com forma conferida, e nada do que vem nele é usado', async () => {
    const live = await start()
    const page = await browser(live)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    await live.settle()
    const stranger = await browser(live)
    const signed = vi.spyOn(live.server.stateSignature, 'signState')
    const send = (from: Browser, componentId: string, payload: unknown) =>
      from.connection.sendMessage({ type: 'SIGNATURE_PATCHES', componentId, payload } as never)

    await send(stranger, handle.componentId!, { accept: true, resend: true })
    await send(stranger, 'nao-existe', { accept: true, resend: true })
    await live.settle()
    expect(signed).not.toHaveBeenCalled()
    expect(JSON.stringify(stranger.received)).not.toContain('STATE_SIGNATURE')

    for (const payload of [undefined, null, 'x', {}, { accept: 'true' }, { accept: 1 }]) {
      stranger.received.length = 0
      await send(stranger, 'x', payload)
      await live.settle()
      expect(stranger.received).toEqual([expect.objectContaining({ type: 'ERROR', code: 'INVALID_MESSAGE' })])
    }

    page.received.length = 0
    const forged = { base: 'x', ops: ['{"title":"forjado"}'], len: 19, data: '{"title":"forjado"}', signature: 'x' }
    await send(page, handle.componentId!, { accept: true, resend: true, patch: forged, signedState: forged, ...forged })
    await live.settle()
    expect(signaturesIn(page.received)).toHaveLength(1)
    expect(JSON.stringify(page.received)).not.toContain('forjado')
    expectCurrent(live, handle)
  })

  it('sem a opção, a mensagem não faz nada', async () => {
    const live = await start({})
    const page = await browser(live)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    await live.settle()
    page.received.length = 0
    await page.connection.sendMessage(
      clientMessages.signaturePatches(handle.componentId!, { accept: true, resend: true }),
    )
    for (let i = 0; i < 12; i++) await edit(live, handle, i)
    expect(Object.keys(Object.assign({}, ...signaturesIn(page.received).map((m) => m.payload)))).toEqual([
      'signedState',
    ])
    expect(signaturesIn(page.received)).toHaveLength(12)
  })
})

describe('o que o servidor guarda', () => {
  it('nada antes de haver remendos a mandar; solta ao desmontar, ao cair e quando para de mudar', async () => {
    const live = await start()
    const page = await browser(live)
    const handle = await open(page)
    const usage = () => live.server.registry.signedPatchUsage
    await handle.call('rename', { title: 'pequeno' })
    await live.settle()
    expect(usage().components).toBe(0)
    await handle.call('seed', { n: 300 })
    await untilPatches(live, handle, page)
    expect(usage().components).toBe(1)
    expect(usage().bytes).toBeLessThan(handle.signedState!.data.length / 5)

    await handle.unmount()
    await live.settle()
    expect(usage()).toEqual({ components: 0, bytes: 0 })

    await handle.mount()
    await handle.call('seed', { n: 300 })
    page.received.length = 0
    await untilPatches(live, handle, page)
    page.connection.destroy()
    await until(() => usage().components === 0, 'a limpeza da conexão')
    expect(usage().bytes).toBe(0)
  })

  it('a retomada cabe em `maxMessageSize`: um texto grande demais para ela nunca vai sem compressão', async () => {
    const live = await start(undefined, { maxMessageSize: 40_000 })
    const page = await browser(live)
    const handle = await open(page)
    await handle.call('seed', { n: 300 })
    for (let i = 0; i < 12; i++) await edit(live, handle, i)
    expect(signaturesIn(page.received).every((m) => m.payload.signedState?.compressed && !m.payload.plain)).toBe(true)
    const id = handle.componentId
    live.drop()
    await until(() => handle.mounted && handle.componentId !== id, 'a volta')
    expect(handle.state.items).toHaveLength(300)
  })
})

describe.each(['websocket', 'sse', 'http'] as const)('transporte %s, em porta de rede', (mode) => {
  async function listen() {
    const app = express()
    const httpServer = http.createServer(app)
    const live = new LiveServer({
      transport: new ExpressTransport(app, httpServer),
      components: [Items],
      httpPrefix: false,
      sse: { heartbeatMs: 0 },
      http: { pollTimeoutMs: 300 },
      stateSignature: { secret: SECRET, renewAsPatch: true, renewInterval: 5 },
    })
    await live.start()
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    servers.push({
      close: async () => {
        await live.shutdown()
        httpServer.closeAllConnections()
        await new Promise<void>((resolve) => httpServer.close(() => resolve()))
      },
    })
    return { live, port: (httpServer.address() as AddressInfo).port }
  }

  it('recebe remendos, volta de uma queda, e retoma em outro servidor', async () => {
    const { live, port } = await listen()
    const attach = async (to: number) => {
      const connection = new LiveConnection({
        url: `ws://127.0.0.1:${to}/api/live/ws`,
        transport: mode,
        reconnectInterval: 30,
        heartbeatInterval: 60_000,
      })
      connections.push(connection)
      await until(() => connection.state.connected && connection.state.connectionId, mode, 10_000)
      expect(connection.state.transport).toBe(mode)
      return connection
    }
    const connection = await attach(port)
    const handle = new LiveComponentHandle<ItemsState>(connection, 'Items', { autoMount: false })
    await handle.mount()
    await handle.call('seed', { n: 300 })

    let round = 0
    /** Edita até o cliente ter aplicado dois remendos seguidos. */
    const patched = async () => {
      for (let inRow = 0, i = 0; inRow < 2; i++) {
        if (i > 40) throw new Error('os remendos não começaram')
        const text = `editado ${round++}`
        await handle.call('edit', { id: 5, text })
        // Só um remendo ou a entrega do texto deixa o cliente com ele sem compressão.
        const arrived = () => {
          const signed = handle.signedState!
          return (live.stateSignature.extractData(signed) as unknown as ItemsState).items[5]?.text === text
        }
        await until(arrived, 'a renovação', 10_000)
        inRow = handle.signedState!.compressed ? 0 : inRow + 1
      }
    }
    await patched()

    const id = handle.componentId
    const before = handle.state
    connection.getTransport()?.close(4000, 'queda')
    await until(() => handle.mounted && handle.componentId !== id, 'a volta', 10_000)
    expect(handle.state).toEqual(before)
    await patched()

    const other = await listen()
    const elsewhere = await attach(other.port)
    const resumed = await elsewhere.sendMessageAndWait(
      clientMessages.rehydrate('c', { component: 'Items', signedState: handle.signedState! }),
    )
    const newId = (resumed.result as { newComponentId: string }).newComponentId
    const state = other.live.registry.getComponent(newId)!.getSerializableState()
    expect(JSON.parse(JSON.stringify(state))).toEqual(handle.state)
  })
})
