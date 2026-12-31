// #50 no hook do React e no composable do Vue: os dois aplicam as operações de lista com o mesmo
// `applyDelta`, dizem ao servidor que as entendem e pedem o estado inteiro quando saem do passo.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { useLive } from '../../packages/vue/src/index'
import { mountWithLive, type Mounted } from '../../packages/vue/src/__tests__/harness'
import { Chat, type ChatState, type Msg } from '../list-fixtures'
import { MemoryLink, links, settle, startMemoryServer, until } from '../memory-server'
import { container, stubDom } from '../react-dom-stub'

const initial: ChatState = { messages: [], title: '', loose: [] }
type Actions = Record<
  'seed' | 'add' | 'remove' | 'editInPlaceThenCopy' | 'pushThenCopy' | 'reverseInPlaceThenCopy',
  (payload?: unknown) => Promise<unknown>
>

let server: LiveServer
let root: Root | null = null
let vue: Mounted<unknown> | null = null
/** Mudanças de lista que o servidor mandou, como chegaram. */
const wire: unknown[] = []

const serverMessages = (componentId: string | null): Msg[] => {
  const state = server.registry.getComponent(componentId ?? '')?.getSerializableState() as ChatState
  return JSON.parse(JSON.stringify(state.messages)) as Msg[]
}

beforeAll(stubDom)
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  wire.length = 0
  MemoryLink.afterMessage = (message: { type?: string; payload?: { delta?: { messages?: unknown } } }) => {
    if (message.type === 'STATE_DELTA' && message.payload?.delta?.messages) wire.push(message.payload.delta.messages)
  }
  server = await startMemoryServer([Chat])
})
afterEach(async () => {
  MemoryLink.afterMessage = null
  root?.unmount()
  root = null
  vue?.unmount()
  vue = null
  await settle()
  _resetPool()
  await server.shutdown()
})

it('React: Live.use recebe operações, mantém os itens que não mudaram e se acerta se sair do passo', async () => {
  let chat!: ReturnType<typeof useLiveComponent<ChatState, Actions>>
  function View() {
    chat = useLiveComponent<ChatState, Actions>('Chat', initial)
    return null
  }
  root = (await import('react-dom/client')).createRoot(container())
  root.render(
    <LiveComponentsProvider transport={() => new MemoryLink()} reconnectInterval={10}>
      <View />
    </LiveComponentsProvider>,
  )
  await until(() => !!chat?.$componentId)

  await chat.seed({ n: 30 })
  await chat.add()
  await until(() => chat.$state.messages.length === 31)
  const before = chat.$state.messages
  await chat.editInPlaceThenCopy({ index: 3 })
  await chat.pushThenCopy()
  await chat.reverseInPlaceThenCopy()
  await until(() => chat.$state.messages[0]?.id === 31)

  expect(chat.$state.messages).toEqual(serverMessages(chat.$componentId))
  expect(wire.filter((change) => !Array.isArray(change))).toHaveLength(4)
  expect(chat.$state.messages.at(-1)).toBe(before[0])

  // Uma operação que não encaixa: o hook pede o estado inteiro e a lista volta a ser a do servidor.
  links[0]!.deliver({
    type: 'STATE_DELTA',
    componentId: chat.$componentId,
    payload: { delta: { messages: { $list: { del: [0, 1, 2], len: 5 } } } },
  })
  await settle()
  expect(links[0]!.sent.some((message) => message.type === 'COMPONENT_SYNC')).toBe(true)
  await chat.remove({ id: 9 })
  await until(() => chat.$state.messages.length === 31)
  expect(chat.$state.messages).toEqual(serverMessages(chat.$componentId))
})

it('Vue: useLive recebe operações no estado reativo e se acerta se sair do passo', async () => {
  const mounted = mountWithLive({ transport: () => new MemoryLink(), reconnectInterval: 10 }, () =>
    useLive<ChatState>('Chat', initial),
  )
  vue = mounted
  const chat = mounted.child
  await until(() => chat.mounted.value)

  await chat.call('seed', { n: 30 })
  await chat.call('add')
  await until(() => chat.state.messages.length === 31)
  await chat.call('editInPlaceThenCopy', { index: 3 })
  await chat.call('pushThenCopy')
  await chat.call('reverseInPlaceThenCopy')
  await until(() => chat.state.messages[0]?.id === 31)

  expect(JSON.parse(JSON.stringify(chat.state.messages))).toEqual(serverMessages(chat.componentId.value))
  expect(wire.filter((change) => !Array.isArray(change))).toHaveLength(4)

  links[0]!.deliver({
    type: 'STATE_DELTA',
    componentId: chat.componentId.value,
    payload: { delta: { messages: { $list: { order: [999], len: 1 } } } },
  })
  await settle()
  expect(links[0]!.sent.some((message) => message.type === 'COMPONENT_SYNC')).toBe(true)
  await chat.call('remove', { id: 9 })
  await until(() => chat.state.messages.length === 31)
  expect(JSON.parse(JSON.stringify(chat.state.messages))).toEqual(serverMessages(chat.componentId.value))
})
