// #50: lista cujos itens têm `id` viaja como operações. Servidor e cliente de verdade, em memória.
import { afterEach, describe, expect, it } from 'vitest'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { getBatcherStats } from '../../packages/core/src/transport/WsSendBatcher'
import { LiveComponentHandle } from '../../packages/client/src/component'
import { LiveConnection } from '../../packages/client/src/connection'
import { testLive, until, type TestComponent, type TestLive } from '../../packages/client/src/testing'
import { Chat, DeepChat, SharedChat, make, type ChatState, type Msg } from '../list-fixtures'

let live: TestLive
afterEach(() => live?.close())

const start = async () => {
  live = await testLive({ components: [Chat, SharedChat, DeepChat] })
  return live
}

/** O que o servidor tem agora. */
function serverMessages(server: LiveServer, component: { componentId: string | null }): Msg[] {
  const instance = server.registry.getComponent(component.componentId ?? '')
  return JSON.parse(JSON.stringify((instance?.getSerializableState() as ChatState).messages)) as Msg[]
}

async function expectEqual(component: TestComponent<ChatState>) {
  await live.settle()
  expect(component.state.messages).toEqual(serverMessages(live.server, component))
}

/** Conexão que guarda o que o servidor mandou, por tipo de mensagem. */
function metered() {
  const frames: { type: string; bytes: number; delta?: Record<string, unknown> }[] = []
  const connection = new LiveConnection({
    url: 'ws://live.test/api/live/ws',
    heartbeatInterval: 60_000,
    reconnectInterval: 5,
    transport: (endpoints) => {
      const transport = live.transport(endpoints)
      const open = transport.open.bind(transport)
      transport.open = (handlers) =>
        open({
          ...handlers,
          onMessage(data) {
            if (typeof data === 'string') {
              for (const message of [JSON.parse(data)].flat() as { type: string; payload?: { delta?: never } }[]) {
                frames.push({
                  type: message.type,
                  bytes: JSON.stringify(message).length,
                  delta: message.payload?.delta,
                })
              }
            }
            handlers.onMessage(data)
          },
        })
      return transport
    },
  })
  const take = () => frames.splice(0)
  const deltaBytes = () =>
    take()
      .filter((f) => f.type === 'STATE_DELTA')
      .reduce((sum, f) => sum + f.bytes, 0)
  return { connection, take, deltaBytes }
}

async function meteredChat(name: string, options: { listOps?: boolean } = {}) {
  const meter = metered()
  await until(() => meter.connection.state.connectionId, 'a conexão')
  const chat = new LiveComponentHandle<ChatState>(meter.connection, name, { autoMount: false })
  if (options.listOps === false) {
    // Cliente da 0.12.2: não diz que entende operações.
    const original = meter.connection.sendMessageAndWait.bind(meter.connection)
    meter.connection.sendMessageAndWait = (message, timeout) => {
      if ('payload' in message && message.payload && typeof message.payload === 'object') {
        delete (message.payload as { listOps?: boolean }).listOps
      }
      return original(message, timeout)
    }
  }
  await chat.mount()
  const server = () => serverMessages(live.server, chat)
  return { ...meter, chat, server }
}

describe.each(['Chat', 'SharedChat'])('%s: quanto trafega com 1.000 itens', (name) => {
  it('acrescentar, editar e remover um item custa o tamanho do item, não o da lista', async () => {
    await start()
    const a = await meteredChat(name)
    await a.chat.call('seed', { n: 1000 })
    const whole = a.deltaBytes()
    expect(whole).toBeGreaterThan(80_000)

    const sizes: Record<string, number> = {}
    for (const [op, payload] of [
      ['add', {}],
      ['edit', { id: 500 }],
      ['remove', { id: 3 }],
      ['addCapped', { max: 1000 }],
      ['reverse', {}],
    ] as const) {
      await a.chat.call(op, payload)
      sizes[op] = a.deltaBytes()
      expect(a.chat.state.messages).toEqual(a.server())
    }
    console.table({
      [`${name}, lista inteira`]: { bytes: whole },
      ...Object.fromEntries(Object.entries(sizes).map(([op, bytes]) => [op, { bytes }])),
    })
    expect(sizes.add).toBeLessThan(400)
    expect(sizes.edit).toBeLessThan(400)
    expect(sizes.remove).toBeLessThan(250)
    expect(sizes.addCapped).toBeLessThan(450)
    // Só a ordem: os ids, sem os itens.
    expect(sizes.reverse).toBeLessThan(6000)
  })
})

describe.each(['Chat', 'SharedChat'])('%s: o que funciona na 0.12.2 continua funcionando', (name) => {
  async function seeded(n = 20) {
    await start()
    const a = await meteredChat(name)
    await a.chat.call('seed', { n })
    await a.chat.call('add') // a partir daqui a lista já foi enviada uma vez: vêm operações
    a.take()
    return a
  }

  it('alterar um item no lugar e reatribuir a cópia da lista', async () => {
    const a = await seeded()
    await a.chat.call('editInPlaceThenCopy', { index: 3 })
    expect(a.chat.state.messages[3]?.done).toBe(true)
    expect(a.chat.state.messages).toEqual(a.server())
    expect(a.deltaBytes()).toBeLessThan(400)
  })

  it('push() e reatribuir', async () => {
    const a = await seeded()
    await a.chat.call('pushThenCopy')
    expect(a.chat.state.messages).toHaveLength(22)
    expect(a.chat.state.messages).toEqual(a.server())
    expect(a.deltaBytes()).toBeLessThan(400)
  })

  it('reverse() e sort() no lugar, e reatribuir', async () => {
    const a = await seeded()
    await a.chat.call('reverseInPlaceThenCopy')
    expect(a.chat.state.messages[0]?.id).toBe(20)
    expect(a.chat.state.messages).toEqual(a.server())
    await a.chat.call('sortInPlaceThenCopy')
    expect(a.chat.state.messages).toEqual(a.server())
  })

  it('reatribuir e alterar o item logo depois, na mesma action', async () => {
    const a = await seeded()
    await a.chat.call('copyThenEditInPlace', { index: 2 })
    const expected = name === 'Chat' // no singleton o envio é imediato, antes da alteração: como na 0.12.2
    expect(a.chat.state.messages[2]?.done === true).toBe(expected)
    // De um jeito ou de outro, a próxima troca acerta o navegador.
    await a.chat.call('copy')
    expect(a.chat.state.messages).toEqual(a.server())
  })

  it('três trocas da lista no mesmo instante', async () => {
    const a = await seeded(50)
    await a.chat.call('addTwo')
    expect(a.chat.state.messages).toEqual(a.server())
    expect(a.chat.state.messages).toHaveLength(52)
  })

  it('setState com a lista e outro campo juntos', async () => {
    const a = await seeded()
    await a.chat.call('viaSetState')
    expect(a.chat.state.title).toBe('com setState')
    expect(a.chat.state.messages).toEqual(a.server())
    expect(a.deltaBytes()).toBeLessThan(450)
  })

  it('lista esvaziada e preenchida de novo', async () => {
    const a = await seeded(3)
    await a.chat.call('seed', { n: 0 })
    expect(a.chat.state.messages).toEqual([])
    await a.chat.call('seed', { n: 4 })
    await a.chat.call('add')
    expect(a.chat.state.messages).toEqual(a.server())
  })

  it('mais da metade mudou: vai a lista inteira', async () => {
    const a = await seeded(10)
    await a.chat.call('setIds', { ids: [100, 101, 102, 103, 104, 105, 0, 1] })
    const [frame] = a.take().filter((f) => f.type === 'STATE_DELTA')
    expect(Array.isArray(frame?.delta?.messages)).toBe(true)
    expect(a.chat.state.messages).toEqual(a.server())
  })

  it('o delta que o ouvinte recebe traz as operações', async () => {
    const a = await seeded()
    const deltas: unknown[] = []
    a.chat.onStateChange((_state, delta) => deltas.push(delta))
    await a.chat.call('remove', { id: 5 })
    expect(deltas).toEqual([{ messages: { $list: { del: [5], len: 20 } } }])
  })
})

describe('ids que não servem: a lista vai inteira', () => {
  it.each([
    ['NaN', [1, null, 3]],
    ['repetido', [1, 2, 2]],
    ['texto e número com a mesma cara são ids diferentes', [1, '1', 2]],
  ])('%s', async (_what, ids) => {
    await start()
    const a = await meteredChat('Chat')
    await a.chat.call('seed', { n: 3 })
    await a.chat.call('add')
    a.take()

    await a.chat.call('setIds', { ids })
    await a.chat.call('editInPlaceThenCopy', { index: 0 })
    await live.settle()
    const deltas = a.take().filter((f) => f.type === 'STATE_DELTA')
    const kinds = deltas.map((f) => (Array.isArray(f.delta?.messages) ? 'inteira' : 'operações'))
    // Com NaN ou id repetido nunca há operações; com 1 e '1' a segunda troca pode ser por operações.
    if (ids.includes(null) || ids.filter((id) => id === 2).length > 1) expect(kinds).toEqual(['inteira', 'inteira'])
    // O navegador recebeu o que o JSON carrega (NaN vira null).
    expect(a.chat.state.messages).toEqual(a.server())
    expect(a.chat.state.messages[0]?.done).toBe(true)
  })

  it('itens sem id, ou que não são objetos', async () => {
    await start()
    const a = await meteredChat('Chat')
    for (const value of [
      [1, 2, 3],
      [{ nome: 'a' }, { nome: 'b' }],
      [[1], [2]],
      [{ id: 1 }, null],
    ]) {
      await a.chat.call('setLoose', { value })
      await a.chat.call('setLoose', { value: [...value, ...value] })
      expect(a.chat.state.loose).toEqual([...value, ...value])
    }
    expect(a.take().some((f) => JSON.stringify(f.delta ?? {}).includes('$list'))).toBe(false)
  })
})

describe('quem não entende operações recebe a lista inteira', () => {
  it('cliente antigo com servidor novo', async () => {
    await start()
    const old = await meteredChat('Chat', { listOps: false })
    await old.chat.call('seed', { n: 30 })
    for (const op of ['add', 'pushThenCopy', 'reverseInPlaceThenCopy'] as const) await old.chat.call(op)
    await old.chat.call('editInPlaceThenCopy', { index: 3 })
    const deltas = old.take().filter((f) => f.type === 'STATE_DELTA')
    expect(deltas.length).toBeGreaterThanOrEqual(5)
    for (const frame of deltas) expect(Array.isArray(frame.delta?.messages)).toBe(true)
    expect(old.chat.state.messages).toEqual(old.server())
  })

  it('singleton: um cliente antigo ligado faz todos receberem a lista inteira; quando ele sai, voltam as operações', async () => {
    await start()
    const novo = await meteredChat('SharedChat')
    await novo.chat.call('seed', { n: 30 })
    await novo.chat.call('add')
    novo.take()
    await novo.chat.call('add')
    expect(JSON.stringify(novo.take().find((f) => f.type === 'STATE_DELTA')?.delta)).toContain('$list')

    const old = await meteredChat('SharedChat', { listOps: false })
    await novo.chat.call('add')
    await novo.chat.call('remove', { id: 2 })
    await live.settle()
    for (const client of [novo, old]) {
      const deltas = client.take().filter((f) => f.type === 'STATE_DELTA')
      expect(deltas).toHaveLength(2)
      for (const frame of deltas) expect(Array.isArray(frame.delta?.messages)).toBe(true)
      expect(client.chat.state.messages).toEqual(novo.server())
    }

    await old.chat.unmount()
    old.connection.destroy()
    await live.settle()
    await novo.chat.call('add') // a primeira depois da saída ainda vai inteira
    await novo.chat.call('add')
    const last = novo
      .take()
      .filter((f) => f.type === 'STATE_DELTA')
      .at(-1)
    expect(JSON.stringify(last?.delta)).toContain('$list')
    expect(novo.chat.state.messages).toEqual(novo.server())
  })
})

describe('quedas e reconexão', () => {
  it('quem perdeu três operações volta igual ao servidor', async () => {
    await start()
    const ana = await live.connect()
    const bob = await live.connect()
    const a = await ana.mount(SharedChat)
    const b = await bob.mount(SharedChat)
    await a.call('seed', { n: 40 })
    await a.call('add')
    await b.waitFor((s) => s.messages.length === 41)

    bob.goOffline()
    await a.call('add')
    await a.call('remove', { id: 10 })
    await a.call('edit', { id: 11 })
    await bob.goOnline()
    await a.call('add')
    await a.call('reverseInPlaceThenCopy')

    await expectEqual(a)
    await expectEqual(b)
    expect(b.state.messages.find((m) => m.id === 11)?.text).toBe('editada')
  })

  it('quem caiu e retomou o próprio componente segue recebendo operações', async () => {
    await start()
    const ana = await live.connect()
    const chat = await ana.mount(Chat)
    await chat.call('seed', { n: 40 })
    await chat.call('add')
    await live.settle()
    const before = chat.state.messages

    await ana.drop()
    expect(chat.state.messages).toEqual(before)
    await chat.call('add')
    await chat.call('remove', { id: 20 })
    await chat.call('editInPlaceThenCopy', { index: 0 })
    await expectEqual(chat)
    expect(chat.state.messages).toHaveLength(41)
  })

  it('três clientes entram num singleton no meio de uma rajada de trocas', async () => {
    await start()
    const first = await (await live.connect()).mount(SharedChat)
    await first.call('seed', { n: 30 })
    const all = [first]
    for (let round = 0; round < 3; round++) {
      const work = (async () => {
        for (let i = 0; i < 6; i++) {
          await first.call('add')
          await first.call(i % 2 ? 'reverseInPlaceThenCopy' : 'pushThenCopy')
          await first.call('remove', { id: round * 6 + i })
        }
      })()
      all.push(await (await live.connect()).mount(SharedChat))
      await work
    }
    for (const client of all) await expectEqual(client)
    // Por rodada: 6 add, 3 push e 6 remoções.
    expect(first.state.messages).toHaveLength(30 + 9)
  })

  it('5.000 itens acrescentados um a um no mesmo instante: a fila transborda e o navegador se acerta', async () => {
    await start()
    const chat = await (await live.connect()).mount(Chat)
    await chat.call('seed', { n: 5 })
    const dropped = getBatcherStats().droppedBackpressure
    await chat.call('burst', { n: 5000 })
    await chat.call('add')
    await expectEqual(chat)
    expect(chat.state.messages).toHaveLength(5006)
    expect(getBatcherStats().droppedBackpressure).toBeGreaterThan(dropped)
  })
})

describe('lista que saiu do passo se acerta sozinha', () => {
  async function tampered() {
    await start()
    const ana = await live.connect()
    const chat = await ana.mount(Chat)
    await chat.call('seed', { n: 10 })
    await chat.call('add')
    return { ana, chat }
  }
  /** Entrega ao cliente uma mensagem que o servidor não mandou. */
  const inject = (chat: TestComponent<ChatState>, delta: unknown) =>
    (chat.handle as unknown as { handleServerMessage(m: unknown): void }).handleServerMessage({
      type: 'STATE_DELTA',
      componentId: chat.componentId,
      payload: { delta },
    })

  it('o navegador perdeu um item: a operação seguinte não encaixa e ele pede o estado inteiro', async () => {
    const { chat } = await tampered()
    inject(chat, { messages: chat.state.messages.slice(0, 5) })
    expect(chat.state.messages).toHaveLength(5)

    await chat.call('add')
    await chat.waitFor((s) => s.messages.length === 12)
    await expectEqual(chat)
  })

  it('ordem com um id que o navegador não tem: sem buraco na lista, e a próxima troca funciona', async () => {
    const { chat } = await tampered()
    const before = chat.state.messages
    inject(chat, { messages: { $list: { order: [99, ...before.map((m) => m.id)], len: 12 } } })
    expect(chat.state.messages).toBe(before)
    expect(chat.state.messages.every(Boolean)).toBe(true)

    await chat.call('remove', { id: 0 })
    await expectEqual(chat)
  })

  it('operações para um campo que aqui não é lista', async () => {
    const { chat } = await tampered()
    inject(chat, { messages: null })
    await chat.call('add')
    await chat.waitFor((s) => Array.isArray(s.messages) && s.messages.length === 12)
    await expectEqual(chat)
  })
})

describe('o navegador escreve a lista', () => {
  it('inclusive com um item sem id; depois o servidor volta a mexer nela', async () => {
    await start()
    const ana = await live.connect()
    const bob = await live.connect()
    const a = await ana.mount(SharedChat)
    const b = await bob.mount(SharedChat)
    await a.call('seed', { n: 8 })
    await a.call('add')

    const written = [make(50), make(51), make(2)]
    await a.set('messages', written)
    await b.waitFor((s) => s.messages.length === 3)
    await expectEqual(a)
    await a.call('add')
    await a.call('editInPlaceThenCopy', { index: 0 })
    await expectEqual(a)
    await expectEqual(b)

    await a.set('messages', [{ user: 'sem id', text: 'x' } as unknown as Msg, make(1)])
    await a.call('copy')
    await expectEqual(a)
    await expectEqual(b)
    expect(b.state.messages).toHaveLength(2)
  })
})

describe('estado inteiro reenviado com uma alteração no lugar ainda não enviada', () => {
  it('quem entra no singleton recebe a alteração; desfeita depois, os dois ficam iguais ao servidor', async () => {
    await start()
    const a = await (await live.connect()).mount(SharedChat)
    await a.call('seed', { n: 10 })
    await a.call('add')
    const original = a.state.messages[4]!.text

    await a.call('editInPlaceOnly', { index: 4, text: 'só no servidor' })
    const b = await (await live.connect()).mount(SharedChat)
    expect(b.state.messages[4]?.text).toBe('só no servidor')
    expect(a.state.messages[4]?.text).toBe(original)

    await a.call('undoInPlaceThenCopy', { index: 4, text: original })
    await expectEqual(a)
    await expectEqual(b)
  })

  it('item acrescentado e retirado no lugar em volta de um pedido de estado inteiro', async () => {
    await start()
    const ana = await live.connect()
    const chat = await ana.mount(Chat)
    await chat.call('seed', { n: 10 })
    await chat.call('add')

    await chat.call('pushInPlaceOnly')
    await ana.connection.sendMessage({ type: 'COMPONENT_SYNC', componentId: chat.componentId ?? '' })
    await chat.waitFor((s) => s.messages.length === 12)
    await chat.call('popInPlaceThenCopy')
    await expectEqual(chat)
    expect(chat.state.messages).toHaveLength(11)
  })
})

describe('delta binário e proxy recursivo', () => {
  it('um delta binário da lista não deixa a operação seguinte fora do passo', async () => {
    await start()
    const chat = await (await live.connect()).mount(Chat)
    chat.handle.setBinaryDecoder((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as Partial<ChatState>)
    await chat.call('seed', { n: 10 })
    await chat.call('add')
    await chat.call('binaryMessages')
    await chat.waitFor((s) => s.messages.length === 12)
    await chat.call('binaryTitle', { title: 'binário' })
    await chat.call('remove', { id: 0 })
    await chat.call('add')
    await expectEqual(chat)
    expect(chat.state.title).toBe('binário')
  })

  it('com proxy recursivo, push() e alteração no lugar chegam como operações', async () => {
    await start()
    const a = await meteredChat('DeepChat')
    await a.chat.call('seed', { n: 200 })
    await a.chat.call('add')
    a.take()
    await a.chat.call('pushInPlaceOnly')
    await a.chat.call('editInPlaceOnly', { index: 7, text: 'no lugar' })
    await live.settle()
    expect(a.chat.state.messages).toEqual(a.server())
    expect(a.chat.state.messages[7]?.text).toBe('no lugar')
    expect(a.deltaBytes()).toBeLessThan(1500)
  })
})

describe('os itens que não mudaram continuam os mesmos objetos', () => {
  it('uma tela pode comparar por referência', async () => {
    await start()
    const chat = await (await live.connect()).mount(Chat)
    await chat.call('seed', { n: 10 })
    await chat.call('add')
    const before = chat.state.messages
    await chat.call('edit', { id: 4 })
    expect(chat.state.messages).not.toBe(before)
    expect(chat.state.messages[3]).toBe(before[3])
    expect(chat.state.messages[4]).not.toBe(before[4])
  })
})
