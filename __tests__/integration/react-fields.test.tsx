// $field, $set e $sync: o que a pessoa digita chega ao servidor, em ordem e no componente certo.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { LiveComponent } from '../../packages/core/src/component/LiveComponent'
import { LiveError } from '../../packages/core/src/protocol/errors'
import type { LiveServer } from '../../packages/core/src/server/LiveServer'
import { LiveComponentsProvider } from '../../packages/react/src/LiveComponentsProvider'
import { useLiveComponent, type UseLiveComponentOptions } from '../../packages/react/src/hooks/useLiveComponent'
import { _resetPool } from '../../packages/react/src/connectionPool'
import { MemoryLink, links, settle, startMemoryServer, until } from '../memory-server'
import { container, stubDom } from '../react-dom-stub'

type State = { text: string; other: string }

/** Um texto por sala, como num banco de dados. */
const db: Record<string, string> = {}
/** Tudo o que o servidor executou, em ordem. */
const ran: string[] = []
/** Quantos envios ainda serão recusados por excesso de mensagens. */
let refusals = 0

class Doc extends LiveComponent<State> {
  static componentName = 'Doc'
  static defaultState = { text: '', other: '' }
  static publicActions = ['setValue', 'save', 'clear'] as const
  constructor(...args: ConstructorParameters<typeof LiveComponent<State>>) {
    super(...args)
    if (this.room === 'proibida') throw new Error('sem acesso')
  }
  protected override onMount() {
    this.state.text = db[this.room ?? ''] ?? ''
  }
  override setValue<K extends keyof State>(payload: { key: K; value: State[K] }) {
    if (refusals > 0) {
      refusals--
      throw new LiveError('RATE_LIMITED', 'Rate limit exceeded')
    }
    if (payload.value === 'recusado') throw new Error('valor recusado')
    ran.push(`${this.room}:${payload.key}=${payload.value}`)
    if (payload.key === 'text') db[this.room ?? ''] = payload.value
    return super.setValue({ ...payload, value: payload.value.trim() as State[K] })
  }
  protected override onDestroy() {
    ran.push(`${this.room}:saiu`)
  }
  save() {
    ran.push(`${this.room}:save`)
    return this.state.text
  }
  clear() {
    this.setState({ text: '', other: '' })
  }
}

let server: LiveServer
let root: Root | null = null
const use = (options?: UseLiveComponentOptions<State>) =>
  useLiveComponent<State, { save(): Promise<string>; clear(): Promise<void> }>(
    'Doc',
    { text: '', other: '' },
    { room: 'a', ...options },
  )
let doc!: ReturnType<typeof use>

function View(options: UseLiveComponentOptions<State>) {
  doc = use(options)
  return null
}
function render(children: ReactNode) {
  root!.render(
    <LiveComponentsProvider transport={() => new MemoryLink()} reconnectInterval={10}>
      {children}
    </LiveComponentsProvider>,
  )
}
async function open(options: UseLiveComponentOptions<State> = {}) {
  render(<View {...options} />)
  await until(() => !!doc?.$componentId && doc.text === (db[options.room ?? 'a'] ?? ''))
}
type Options = Parameters<typeof doc.$field>[1]
const type = (value: string, options?: Options, key: keyof State = 'text') =>
  doc.$field(key, options).onChange({ target: { value } })
const blur = (options: Options = { syncOn: 'blur' }) => doc.$field('text', options).onBlur()
const shown = (options?: Options) => doc.$field('text', options).value
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(stubDom)
afterAll(() => vi.unstubAllGlobals())
beforeEach(async () => {
  for (const key of Object.keys(db)) delete db[key]
  ran.length = 0
  refusals = 0
  doc = undefined as unknown as typeof doc
  server = await startMemoryServer([Doc])
  root = (await import('react-dom/client')).createRoot(container())
})
afterEach(async () => {
  root?.unmount()
  root = null
  await settle()
  _resetPool()
  await server.shutdown()
})

describe('antes de uma action', () => {
  it.each(['change', 'blur'] as const)('o campo agendado chega primeiro (syncOn: %s)', async (syncOn) => {
    await open()
    type('novo', { syncOn })
    if (syncOn === 'blur') blur()
    expect(await doc.save()).toBe('novo')
    await wait(400)
    expect(ran).toEqual(['a:text=novo', 'a:save'])
  })

  it('a action que esvazia o formulário vale: o texto não volta', async () => {
    await open()
    type('rascunho', { syncOn: 'blur' })
    blur()
    await doc.clear()
    await wait(400)
    expect([shown(), doc.$dirty]).toEqual(['', false])
  })

  it('campo ainda em edição (blur) ou manual não sai sozinho', async () => {
    await open()
    type('sem blur', { syncOn: 'blur' })
    type('manual', { syncOn: 'manual' }, 'other')
    await doc.save()
    expect(ran).toEqual(['a:save'])
    expect(shown()).toBe('sem blur')
  })
})

describe('ao sair', () => {
  it.each([
    ['só o componente', null],
    ['a página inteira, com o provider', undefined],
  ])('entrega o que faltava e depois desmonta: %s', async (_, rest) => {
    await open()
    type('agendado')
    type('sem blur', { syncOn: 'blur' }, 'other')
    if (rest === null) render(null)
    else root!.render(null)
    await wait(300)
    expect(ran).toEqual(['a:text=agendado', 'a:other=sem blur', 'a:saiu'])
  })

  it('fechar antes de o mount responder também entrega', async () => {
    render(<View />)
    await until(() => !!links[0]?.sent.some((m) => m.type === 'COMPONENT_MOUNT'))
    type('cedo')
    render(null)
    await wait(300)
    expect(ran).toEqual(['a:text=cedo', 'a:saiu'])
  })

  it('StrictMode: um envio só', async () => {
    root!.render(
      <StrictMode>
        <LiveComponentsProvider transport={() => new MemoryLink()} reconnectInterval={10}>
          <View />
        </LiveComponentsProvider>
      </StrictMode>,
    )
    await until(() => !!doc?.$componentId)
    type('uma vez')
    await until(() => ran.length > 0)
    await wait(200)
    expect(ran).toEqual(['a:text=uma vez'])
  })
})

describe('troca de sala', () => {
  it.each(['change', 'blur', 'manual'] as const)('o texto de uma nunca vai para a outra (%s)', async (syncOn) => {
    Object.assign(db, { a: 'A', b: 'B' })
    await open({ room: 'a' })
    type('texto de A', { syncOn })
    await wait(10)
    render(<View room="b" />)
    await until(() => shown({ syncOn }) === 'B')
    await wait(300)
    expect(db).toEqual({ a: syncOn === 'manual' ? 'A' : 'texto de A', b: 'B' })
  })

  it('sem conexão, o texto da sala antiga não é gravado na nova', async () => {
    Object.assign(db, { a: 'A', b: 'B' })
    await open({ room: 'a' })
    links[0]!.drop()
    await until(() => !doc.$connected)
    type('texto de A')
    await wait(0)
    render(<View room="b" />)
    await until(() => !!doc.$componentId && doc.text === 'B')
    await wait(300)
    expect(db.b).toBe('B')
  })

  it('sala recusada: nada da anterior fica na tela', async () => {
    db.a = 'segredo'
    await open({ room: 'a' })
    render(<View room="proibida" />)
    await until(() => doc.$error === 'sem acesso')
    expect([doc.$componentId, doc.text]).toEqual([null, ''])
  })
})

describe('resposta do servidor', () => {
  it('queda durante o envio: o texto fica na tela e sai de novo', async () => {
    db.a = 'antigo'
    await open()
    type('novo', { debounce: 0 })
    await until(() => links[0]!.sent.some((m) => m.action === 'setValue'))
    links[0]!.drop()
    ran.length = 0
    db.a = 'antigo'
    await until(() => !doc.$connected)
    expect(shown()).toBe('novo')
    await until(() => !!doc.$componentId && !doc.$dirty)
    expect([shown(), db.a]).toEqual(['novo', 'novo'])
  })

  it('valor corrigido pelo servidor aparece no campo', async () => {
    await open()
    type('  com espaços  ')
    await until(() => shown() === 'com espaços')
    expect(doc.$dirty).toBe(false)
  })

  it('$sync rejeita com a recusa, e o campo volta ao valor do servidor', async () => {
    db.a = 'antigo'
    await open()
    type('recusado', { syncOn: 'manual' })
    await expect(doc.$sync()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'valor recusado' })
    await until(() => shown() === 'antigo' && doc.$error === 'valor recusado')
  })

  it.each(['valor recusado', 'queda durante o envio'])('%s: $error some quando dá certo', async (why) => {
    await open()
    type(why === 'valor recusado' ? 'recusado' : 'bom', { debounce: 0 })
    if (why === 'valor recusado') {
      // A recusa aparece, e o componente continua montado: quem trava botões com `$ready` pode tentar de novo.
      await until(() => doc.$errorCode === 'ACTION_FAILED' && doc.$status === 'error' && doc.$ready)
      type('bom', { debounce: 0 })
    } else {
      await until(() => links[0]!.sent.some((m) => m.action === 'setValue'))
      links[0]!.drop()
    }
    const connections = why === 'valor recusado' ? 1 : 2
    await until(() => links.length === connections && db.a === 'bom' && !doc.$dirty)
    await until(() => doc.$status === 'synced' && doc.$ready)
  })

  it('valor corrigido enquanto o anterior ainda era recusado: $error some', async () => {
    await open()
    type('recusado', { debounce: 0 })
    await until(() => links[0]!.sent.some((m) => m.action === 'setValue'))
    type('bom', { debounce: 0 }) // a recusa ainda não chegou
    await until(() => db.a === 'bom' && !doc.$dirty)
    await until(() => doc.$status === 'synced')
    expect(doc.$error).toBeNull()
  })

  it('um campo aceito que já estava a caminho não apaga a recusa de outro', async () => {
    await open()
    type('recusado', { syncOn: 'manual' })
    type('bom', { syncOn: 'manual' }, 'other')
    await expect(doc.$sync()).rejects.toMatchObject({ message: 'valor recusado' })
    await until(() => !doc.$dirty)
    await settle()
    expect(doc.$error).toBe('valor recusado')
  })

  it('recusado por excesso de mensagens: sai sozinho quando o limite passa', async () => {
    await open()
    refusals = 2
    type('importante', { debounce: 0 })
    await until(() => refusals === 1)
    await settle()
    expect([db.a, shown(), doc.$dirty]).toEqual([undefined, 'importante', true])
    await vi.waitFor(() => expect(db.a).toBe('importante'), 5000)
    await until(() => !doc.$dirty && doc.$ready)
    const sent = links[0]!.sent.filter((m) => m.action === 'setValue')
    expect(sent).toHaveLength(3)
  })

  it('$sync rejeita sem componente montado, e o texto sai quando ele montar', async () => {
    await open()
    links[0]!.drop()
    await until(() => !doc.$connected)
    type('sem rede')
    await expect(doc.$sync()).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
    await until(() => db.a === 'sem rede')
  })

  it('blur sem mudança solta o campo; desfazer durante o envio também é enviado', async () => {
    db.a = 'v1'
    await open()
    const options = { syncOn: 'blur' } as const
    type('v1x', options)
    type('v1', options)
    blur()
    expect([doc.$dirty, ran]).toEqual([false, []])

    type('v2', options)
    blur()
    type('v1', options) // a resposta de 'v2' ainda não chegou
    blur()
    await until(() => !doc.$dirty)
    expect([db.a, shown()]).toEqual(['v1', 'v1'])
  })
})

describe('montagem manual', () => {
  it('$unmount() fica desmontado, também depois de uma queda, até $mount()', async () => {
    await open()
    await doc.$unmount()
    await wait(200)
    links[0]!.drop()
    await until(() => links.length === 2 && doc.$connected)
    await wait(200)
    expect(doc.$componentId).toBeNull()
    await expect(doc.save()).rejects.toMatchObject({ code: 'NOT_MOUNTED' })
    await doc.$mount()
    await until(() => !!doc.$componentId)
  })

  it('autoMount que muda: true monta, false não desmonta', async () => {
    render(<View autoMount={false} />)
    await until(() => doc?.$connected)
    await wait(50)
    render(<View autoMount />)
    await until(() => doc.$ready)
    const id = doc.$componentId
    render(<View autoMount={false} />)
    await wait(50)
    expect(doc.$componentId).toBe(id)
    links[0]!.drop()
    await until(() => !doc.$connected)
    await until(() => doc.$ready)
  })

  it('autoMount desligado antes de conectar não monta', async () => {
    render(<View autoMount />)
    render(<View autoMount={false} />)
    await until(() => doc?.$connected)
    await wait(200)
    expect(doc.$componentId).toBeNull()
  })

  it('autoMount: false espera $mount() e depois volta sozinho das quedas', async () => {
    render(<View autoMount={false} />)
    await until(() => doc?.$connected)
    await wait(200)
    expect(doc.$componentId).toBeNull()
    await doc.$mount()
    await until(() => !!doc.$componentId)
    links[0]!.drop()
    await until(() => !doc.$connected)
    await until(() => !!doc.$componentId)
  })
})

it('o componente não se passa por Promise nem manda JSON.stringify ao servidor', async () => {
  db.a = 'x'
  await open()
  const sent = links[0]!.sent.length
  expect(await Promise.resolve(doc)).toBe(doc)
  expect(JSON.parse(JSON.stringify(doc))).toEqual({ text: 'x', other: '' })
  expect(String(doc)).toBe('[LiveComponent Doc]')
  expect(links[0]!.sent).toHaveLength(sent)
})
