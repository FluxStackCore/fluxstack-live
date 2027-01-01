// Um singleton é um membro só da sala, com várias pessoas olhando (#83): o que chega à sala chega a todas.
import { afterEach, describe, expect, it } from 'vitest'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveRoom } from '../../packages/core/src/rooms/LiveRoom'
import { type TestLive, testLive, until } from '../../packages/client/src/testing'

class Typed extends LiveRoom<{ topic: string }, Record<string, never>, { msg: { text: string } }> {
  static override roomName = 'typed'
  static override defaultState = { topic: 'old' }
  static override defaultMeta = {}
  static override $options = { clientEvents: ['msg'] as string[] }
}
class Lobby extends LiveComponent<{ room: string }> {
  static componentName = 'Lobby'
  static singleton = true
  static publicActions = ['enter', 'leave'] as const
  static updatableFields = [] as const
  static defaultState = { room: '' }
  async enter({ room }: { room: string }) {
    if (room === 'plain') await this.$room('plain').join({ topic: 'old' })
    else await this.$room(Typed, 'x').join()
  }
  async leave({ room }: { room: string }) {
    if (room === 'plain') await this.$room('plain').leave()
    else await this.$room(Typed, 'x').leave()
  }
}

let live: TestLive
afterEach(() => live.close())

describe.each(['plain', 'typed:x'])('sala %s', (room) => {
  const open = async () => {
    const client = await live.connect()
    const lobby = await client.mount(Lobby)
    return {
      client,
      lobby,
      room: lobby.room<{ topic: string }>(room),
      texts: () => lobby.events.filter(({ event }) => event === 'msg'),
    }
  }
  const emit = (text: string) => live.server.roomManager.emitToRoom(room, 'msg', { text })

  it('o evento chega a cada pessoa uma vez, também a quem abriu depois de o componente entrar na sala', async () => {
    live = await testLive({ components: [Lobby], rooms: [Typed] })
    const [ana, bia] = [await open(), await open()]
    await ana.lobby.call('enter', { room })
    const caio = await open()
    await live.settle()
    expect(emit('oi')).toBe(1)
    await live.settle()
    for (const person of [ana, bia, caio])
      expect(person.texts()).toEqual([{ room, event: 'msg', data: { text: 'oi' } }])
    expect(live.server.roomManager.getMemberCount(room)).toBe(1)
  })

  it('a primeira pessoa sai, e as outras continuam recebendo uma vez só', async () => {
    live = await testLive({ components: [Lobby], rooms: [Typed] })
    const [ana, bia, caio] = [await open(), await open(), await open()]
    await ana.lobby.call('enter', { room })
    await ana.client.close()
    await live.settle()
    emit('depois')
    await live.settle()
    expect([bia.texts().length, caio.texts().length]).toEqual([1, 1])
  })

  it('o estado da sala é o mesmo em todas as telas, e quem chega o recebe', async () => {
    live = await testLive({ components: [Lobby], rooms: [Typed] })
    const [ana, bia] = [await open(), await open()]
    await ana.lobby.call('enter', { room })
    await until(() => bia.room.state.topic === 'old', 'a Bia ver a sala')
    live.server.roomManager.setRoomState(room, { topic: 'new' })
    const caio = await open()
    await until(
      () => [ana, bia, caio].every((person) => person.room.state.topic === 'new'),
      'todas verem o assunto novo',
    )
  })

  it('o que uma tela manda chega às outras, e não volta para ela', async () => {
    live = await testLive({ components: [Lobby], rooms: [Typed] })
    const [ana, bia, caio] = [await open(), await open(), await open()]
    await ana.lobby.call('enter', { room })
    await live.settle()
    bia.room.emit('msg', { text: 'da Bia' })
    await live.settle()
    expect([ana, bia, caio].map((person) => person.texts().length)).toEqual([1, 0, 1])
    bia.room.setState({ topic: 'da Bia' })
    await live.settle()
    // Numa sala com classe só o servidor grava o estado: a escrita é desfeita.
    const topic = room === 'plain' ? 'da Bia' : 'old'
    expect([ana, bia, caio].map((person) => person.room.state.topic)).toEqual([topic, topic, topic])
  })

  it('sair da sala vale para todas', async () => {
    live = await testLive({ components: [Lobby], rooms: [Typed] })
    const [ana, bia] = [await open(), await open()]
    await ana.lobby.call('enter', { room })
    await ana.lobby.call('leave', { room })
    await live.settle()
    emit('tarde')
    await live.settle()
    expect([ana.texts(), bia.texts()]).toEqual([[], []])
  })
})
