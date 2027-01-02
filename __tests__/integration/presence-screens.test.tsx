// A presença e o estado da sala redesenham a tela, em React e em Vue, com um LiveServer real.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveRoom } from '../../packages/core/src/rooms/LiveRoom'
import { buildRoomFrame, msgpackCodec } from '../../packages/core/src/rooms/RoomCodec'
import { LiveComponentsProvider, useLiveComponents } from '../../packages/react/src/LiveComponentsProvider'
import { Live } from '../../packages/react/src/components/Live'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { computed, mountWithLive, type Mounted } from '../../packages/vue/src/__tests__/harness'
import { MemoryLink, byToken, links, settle, startMemoryServer, until } from '../memory-server'

class TeamRoom extends LiveRoom<{ topic: string }, object, object, { name: string; typing: boolean }> {
  static roomName = 'team'
  static defaultState = { topic: '' }
  static presence = { graceMs: 200 }
}
class Team extends LiveComponent<{ name: string }> {
  static componentName = 'Team'
  static defaultState = { name: '' }
  static mountFields = ['name'] as const
  static publicActions = ['typing', 'leaveTeam', 'setTopic'] as const
  protected async onMount() {
    await this.enter()
  }
  protected onRehydrate() {
    void this.enter()
  }
  private async enter() {
    const room = this.$room(TeamRoom, 'x')
    await room.join()
    room.presence.set({ name: this.state.name })
  }
  typing(p: { on: boolean }) {
    this.$room(TeamRoom, 'x').presence.set({ typing: p.on })
  }
  setTopic(p: { topic: string }) {
    this.$room(TeamRoom, 'x').setState({ topic: p.topic })
  }
  async leaveTeam() {
    await this.$room(TeamRoom, 'x').leave()
  }
}

let server: LiveServer
let root: Root | null = null
let vue: Mounted<ReturnType<typeof useVueTeam>> | null = null

beforeAll(() => {
  const doc = {
    nodeType: 9,
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', {
    document: doc,
    event: undefined,
    HTMLIFrameElement: class {},
    addEventListener() {},
    removeEventListener() {},
  })
})
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  screen = ''
  duringRender = null
  server = await startMemoryServer([Team])
  server.useRoom(TeamRoom)
  server.useAuth(byToken)
})
afterEach(async () => {
  root?.unmount()
  vue?.unmount()
  root = null
  vue = null
  await settle()
  _resetPool()
  await server.shutdown()
})

let screen = ''
let field: string | undefined
let silentRenders = 0
let actions: {
  typing(p: { on: boolean }): Promise<unknown>
  leaveTeam(): Promise<unknown>
  setTopic(p: { topic: string }): Promise<unknown>
}
let login: ReturnType<typeof useLiveComponents>['authenticate']

/** Roda no render, logo depois do `Live.use`: antes de o efeito dele registrar o componente. */
let duringRender: ((componentId: string) => void) | null = null

function TeamScreen() {
  const team = Live.use(Team, { initialState: { name: 'Ana' } })
  login = useLiveComponents().authenticate
  actions = team
  if (team.$componentId) duringRender?.(team.$componentId)
  screen = team
    .$room<TeamRoom>('team:x')
    .presence.map((p) => `${p.name}${p.me ? ' (eu)' : ''}${p.typing ? ' digitando' : ''}`)
    .join(', ')
  return null
}
function Silent() {
  Live.use(Team, { initialState: { name: 'Ana' } })
  silentRenders++
  return null
}
/** Só lê o estado da sala: nem a presença dela, nem o estado do componente. */
function TopicScreen() {
  const team = Live.use(Team, { initialState: { name: 'Ana' } })
  actions = team
  const room = team.$room<TeamRoom>('team:x')
  screen = `${room.joined ? 'dentro' : 'fora'}: ${room.state.topic ?? ''}`
  return null
}
/** O campo direto na sala, sem `.state`. */
function FieldScreen() {
  field = Live.use(Team, { initialState: { name: 'Ana' } }).$room<TeamRoom>('team:x').topic
  return null
}
async function react(screens = [<TeamScreen key="team" />]) {
  const { createRoot } = await import('react-dom/client')
  root = createRoot({
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: document,
    addEventListener() {},
    removeEventListener() {},
    textContent: '',
  } as unknown as Element)
  root.render(
    <LiveComponentsProvider transport={() => new MemoryLink()} reconnectInterval={10} auth={{ token: 'ana' }}>
      {screens}
      <Silent />
    </LiveComponentsProvider>,
  )
}
function useVueTeam() {
  const team = useLive<{ name: string }>('Team', { name: 'Vera' })
  const room = team.room<TeamRoom>('team:x')
  // O handle guardado fora também é reativo.
  const line = computed(() => room.presence.map((p) => `${p.name}${p.typing ? ' digitando' : ''}`).join(', '))
  const topic = computed(() => `${room.joined ? 'dentro' : 'fora'}: ${room.state.topic ?? ''}`)
  return { ...team, line, topic }
}
const mountVue = () =>
  (vue = mountWithLive(
    { transport: () => new MemoryLink(), reconnectInterval: 10, auth: { token: 'vera' } },
    useVueTeam,
  ))

describe('presença na tela', () => {
  it('React e Vue veem um ao outro, digitando, saindo e voltando de uma queda', async () => {
    await react()
    await until(() => screen === 'Ana (eu)')
    const { child } = mountVue()
    await until(() => screen === 'Ana (eu), Vera' && child.line.value === 'Ana, Vera')

    const before = silentRenders
    await child.call('typing', { on: true })
    await until(() => screen === 'Ana (eu), Vera digitando')
    expect(silentRenders).toBe(before)
    await actions.typing({ on: true })
    await until(() => child.line.value === 'Ana digitando, Vera digitando')

    links[1]!.drop()
    await until(() => links.length === 3 && child.line.value.includes('Vera') && child.mounted.value)
    links[0]!.drop()
    await until(() => links.length === 4 && screen === 'Ana (eu), Vera')

    await actions.leaveTeam()
    await until(() => screen === '')
    // O outro componente da página de Ana continua na sala.
    await settle()
    expect(child.line.value).toBe('Ana, Vera')
    vue?.unmount()
    vue = null
  })

  it('React: a mudança que chega entre o render e o registro não é apagada pela lista mais antiga', async () => {
    duringRender = (componentId) => {
      duringRender = null
      const change = { $presence: { 'u:bia': { id: 'bia', tabs: 1, name: 'Bia' } } }
      const frame = buildRoomFrame(0x03, componentId, 'team:x', '$state:update', msgpackCodec.encode({ state: change }))
      links[0]!.deliver(frame)
    }
    await react()
    await until(() => screen.includes('Ana (eu)'))
    await settle()
    expect(screen).toBe('Bia, Ana (eu)')
  })

  it('React: a troca de login mostra quem eu sou agora', async () => {
    await react()
    await until(() => screen === 'Ana (eu)')
    await login({ token: 'outra' })
    // O nome era da conta anterior.
    await until(() => screen === 'undefined (eu)')
  })
})

describe('estado da sala na tela', () => {
  it('React e Vue mostram o que muda, sem copiar para o estado do componente', async () => {
    await react([<TopicScreen key="topic" />, <FieldScreen key="field" />])
    await until(() => screen === 'dentro: ')
    const { child } = mountVue()
    await until(() => child.topic.value === 'dentro: ')

    const before = silentRenders
    await child.call('setTopic', { topic: 'um' })
    await until(() => screen === 'dentro: um' && field === 'um' && child.topic.value === 'dentro: um')
    // Quem não lê a sala não é redesenhado.
    expect(silentRenders).toBe(before)

    links[0]!.drop()
    await child.call('setTopic', { topic: 'dois' })
    await until(() => links.length === 3 && screen === 'dentro: dois' && field === 'dois')

    await actions.leaveTeam()
    await until(() => screen === 'fora: dois')
  })
})
