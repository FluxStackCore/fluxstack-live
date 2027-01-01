// #76: `sendBinaryDelta` com um objeto que perdeu chaves, no cliente puro, no React e no Vue.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { testLive, type TestLive } from '../../packages/client/src/testing'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive, type Mounted } from '../../packages/vue/src/__tests__/harness'
import { MemoryLink, settle, startMemoryServer, until } from '../memory-server'
import { container, stubDom } from '../react-dom-stub'

type Players = Record<string, { x: number; bag?: Record<string, number> }>
type GameState = { players: Players; tick: number }

const encode = (delta: Partial<GameState>) => new TextEncoder().encode(JSON.stringify(delta))
const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as Partial<GameState>

/** Formato fixo: por jogador, a letra e um float. Não tem como escrever `null`. */
function encodeFixed({ players = {} }: Partial<GameState>): Uint8Array {
  const view = new DataView(new ArrayBuffer(Object.keys(players).length * 5))
  Object.entries(players).forEach(([name, player], i) => {
    view.setUint8(i * 5, name.charCodeAt(0))
    view.setFloat32(i * 5 + 1, player.x)
  })
  return new Uint8Array(view.buffer)
}
function decodeFixed(bytes: Uint8Array): Partial<GameState> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const players: Players = {}
  for (let at = 0; at < bytes.length; at += 5) {
    players[String.fromCharCode(view.getUint8(at))] = { x: view.getFloat32(at + 1) }
  }
  return { players }
}

const initial: GameState = { players: { a: { x: 1 }, b: { x: 2 } }, tick: 0 }

class Game extends LiveComponent<GameState> {
  static componentName = 'Game'
  static publicActions = ['removeA', 'removeFixed', 'removeInside', 'addThenRemove', 'fail', 'step', 'play'] as const
  static updatableFields = [] as const
  static defaultState = initial

  private without(name: string): Players {
    const { [name]: _, ...players } = this.state.players
    return players
  }
  removeA() {
    this.sendBinaryDelta({ players: this.without('a') }, encode)
  }
  removeFixed() {
    this.sendBinaryDelta({ players: this.without('a') }, encodeFixed)
  }
  removeInside() {
    this.setState({ players: { b: { x: 2, bag: { gold: 1, ruby: 2 } } } })
    this.sendBinaryDelta({ players: { b: { x: 2, bag: { gold: 1 } } } }, encode)
  }
  addThenRemove() {
    this.setState({ players: { ...this.state.players, c: { x: 3 } } })
    this.sendBinaryDelta({ players: this.without('c') }, encode)
  }
  fail() {
    this.sendBinaryDelta({ players: {} }, () => {
      throw new Error('não cabe')
    })
  }
  step() {
    this.sendBinaryDelta({ tick: this.state.tick + 1 }, encode)
  }
  /** Uma sequência de trocas, cada uma por um caminho. */
  play(steps: { how: 'setState' | 'assign' | 'binary'; players: Players }[]) {
    for (const { how, players } of steps) {
      if (how === 'setState') this.setState({ players })
      else if (how === 'assign') this.state.players = players
      else this.sendBinaryDelta({ players, tick: this.state.tick + 1 }, encode)
    }
  }
}

describe('cliente puro', () => {
  let live: TestLive
  afterEach(() => live.close())

  async function start(decoder = decode) {
    live = await testLive({ components: [Game] })
    const client = await live.connect()
    const game = await client.mount(Game)
    game.handle.setBinaryDecoder(decoder)
    const server = () =>
      JSON.parse(JSON.stringify(live.server.registry.getComponent(game.componentId!)!.state)) as GameState
    return { client, game, server }
  }

  it.each([
    ['removeA', { b: { x: 2 } }],
    ['removeInside', { b: { x: 2, bag: { gold: 1 } } }],
    ['addThenRemove', { a: { x: 1 }, b: { x: 2 } }],
  ])('%s: o navegador fica igual ao servidor', async (action, players) => {
    const { game, server } = await start()
    await game.call(action)
    expect(game.state.players).toEqual(players)
    expect(server().players).toEqual(players)
  })

  it('encoder de formato fixo, que não sabe escrever null', async () => {
    const { game } = await start(decodeFixed)
    await game.call('removeFixed')
    expect(game.state.players).toEqual({ b: { x: 2 } })
  })

  it('encoder que lança: nada muda em nenhum dos lados', async () => {
    const { game, server } = await start()
    await expect(game.call('fail')).rejects.toThrow()
    await live.settle()
    expect(game.state).toEqual(initial)
    expect(server()).toEqual(initial)
  })

  it('campo simples: uma mudança de estado só', async () => {
    const { game } = await start()
    const changes: unknown[] = []
    game.onStateChange((_, delta) => changes.push(delta))
    await game.call('step')
    await live.settle()
    expect(changes).toEqual([{ tick: 1 }])
  })

  it('sequências misturando setState, atribuição, binário e quedas', async () => {
    const { client, game, server } = await start()
    let seed = 76
    const int = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return (seed >> 8) % n
    }
    const some = <T,>(names: string, value: () => T) =>
      Object.fromEntries([...names].filter(() => int(2)).map((name) => [name, value()] as const))
    const players = (): Players =>
      some('abcd', () => (int(2) ? { x: int(3) } : { x: int(3), bag: some('xyz', () => int(2)) }))

    for (let round = 0; round < 60; round++) {
      const steps = Array.from({ length: 1 + int(4) }, () => ({
        how: (['setState', 'assign', 'binary'] as const)[int(3)]!,
        players: players(),
      }))
      await game.call('play', steps)
      await live.settle()
      expect(game.state, JSON.stringify({ round, steps })).toEqual(server())
      if (int(10) === 0) await client.drop()
    }
  })
})

describe('React e Vue', () => {
  let server: LiveServer
  let root: Root | null = null
  let vue: Mounted<unknown> | null = null

  beforeAll(stubDom)
  afterAll(() => vi.unstubAllGlobals())
  beforeEach(async () => {
    server = await startMemoryServer([Game])
  })
  afterEach(async () => {
    root?.unmount()
    root = null
    vue?.unmount()
    vue = null
    await settle()
    _resetPool()
    await server.shutdown()
  })

  it('React: a chave removida sai da tela', async () => {
    let game!: ReturnType<typeof useLiveComponent<GameState, { removeA(): Promise<void>; step(): Promise<void> }>>
    function View() {
      game = useLiveComponent<GameState, { removeA(): Promise<void>; step(): Promise<void> }>('Game', initial, {
        binaryDecoder: decode,
      })
      return null
    }
    root = (await import('react-dom/client')).createRoot(container())
    root.render(
      <LiveComponentsProvider transport={() => new MemoryLink()} reconnectInterval={10}>
        <View />
      </LiveComponentsProvider>,
    )
    await until(() => !!game?.$componentId && game.$status === 'synced')
    await game.removeA()
    await game.step()
    await until(() => game.tick === 1)
    expect(game.players).toEqual({ b: { x: 2 } })
  })

  // O Vue não tem decoder para `sendBinaryDelta`: as remoções chegam porque vão em JSON.
  it('Vue: a chave removida sai do estado', async () => {
    const mounted = mountWithLive({ transport: () => new MemoryLink(), reconnectInterval: 10 }, () =>
      useLive<GameState>('Game', structuredClone(initial)),
    )
    vue = mounted
    await until(() => mounted.child.mounted.value)
    await mounted.child.call('removeA')
    await until(() => !('a' in mounted.child.state.players))
    expect(mounted.child.state.players).toEqual({ b: { x: 2 } })
  })
})
