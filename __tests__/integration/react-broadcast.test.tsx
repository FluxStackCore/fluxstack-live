// `$onBroadcast` recebe só o que foi dito na sala do componente.
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { Root } from 'react-dom/client'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { MemoryLink, settle, startMemoryServer, until } from '../memory-server'

class Notes extends LiveComponent<{ n: number }> {
  static componentName = 'Notes'
  static defaultState = { n: 0 }
  static publicActions = ['say'] as const
  say(text: string) {
    this.broadcast('note', text)
  }
}

let server: LiveServer
let root: Root
const heard: Record<string, unknown[]> = { a1: [], a2: [], b: [] }
const live: Record<string, { $componentId: string | null; say(text: string): Promise<void> }> = {}

function Listener({ name, room }: { name: string; room: string }) {
  const notes = useLiveComponent('Notes', { n: 0 }, { room, persistKey: name })
  notes.$onBroadcast((event) => heard[name]!.push(event.data))
  live[name] = notes as unknown as (typeof live)[string]
  return null
}

beforeAll(() => {
  const doc = { nodeType: 9, readyState: 'complete', addEventListener() {}, activeElement: null }
  const listeners = { addEventListener() {}, removeEventListener() {} }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', { document: doc, event: undefined, HTMLIFrameElement: class {}, ...listeners })
})
afterAll(() => vi.unstubAllGlobals())
afterEach(async () => {
  root.unmount()
  await settle()
  _resetPool()
  await server.shutdown()
})

it('dois componentes na sala A e um na B, na mesma página', async () => {
  server = await startMemoryServer([Notes])
  const { createRoot } = await import('react-dom/client')
  const node = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml' }
  const events = { ownerDocument: document, addEventListener() {}, removeEventListener() {}, textContent: '' }
  root = createRoot({ ...node, ...events } as unknown as Element)
  root.render(
    <LiveComponentsProvider transport={() => new MemoryLink()}>
      <Listener name="a1" room="A" />
      <Listener name="a2" room="A" />
      <Listener name="b" room="B" />
    </LiveComponentsProvider>,
  )
  await until(() => ['a1', 'a2', 'b'].every((name) => live[name]?.$componentId))
  await live.a1!.say('oi')
  await settle()
  expect(heard).toEqual({ a1: [], a2: ['oi'], b: [] })
})
