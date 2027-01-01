import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { _internals, liveStripPlugin } from '../../build/index'

const root = mkdtempSync(join(tmpdir(), 'live-stub-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function stub(source: string) {
  const file = join(root, 'Sample.ts')
  writeFileSync(file, source)
  return _internals.extractMeta(file)[0]
}
const BODY = `{
  static componentName = 'Counter'
  static publicActions = ['increment'] as const
  static defaultState = { count: 0 }
  increment() { this.state.count++ }
}`

describe('stub: formas de declarar a classe', () => {
  it.each([
    ['tipo escrito direto', 'LiveComponent<{ count: number }>'],
    ['dois tipos escritos direto', 'LiveComponent<{ count: number }, { secret: { key: string } }>'],
    ['tipo com função', 'LiveComponent<{ count: number; f: () => { a: string } }>'],
    ['tipo com nome', 'LiveComponent<State>'],
    ['typeof', 'LiveComponent<typeof Counter.defaultState>'],
    ['implements genérico', 'LiveComponent<{ count: number }> implements Has<{ a: 1 }>, Other'],
    ['comentário antes do corpo', 'LiveComponent<State> /* { */ // {\n'],
  ])('%s', (_name, heritage) => {
    const meta = stub(`export class Counter extends ${heritage} ${BODY}`)
    expect(meta?.componentName).toBe('Counter')
    expect(meta?.publicActions).toBe("['increment']")
    expect(meta?.defaultState).toContain('count: 0')
  })

  it('chaves dentro de texto e comentário não encerram a classe nem o estado', () => {
    const meta = stub(`export class A extends LiveComponent<State> {
      static componentName = 'A'
      hint = '}' // }
      static defaultState = { text: 'fecha } aqui', /* } */ n: 1 }
      static publicActions = ['go'] as const
    }`)
    expect(meta?.publicActions).toBe("['go']")
    expect(meta?.defaultState).toContain('n: 1')
  })

  it('anotação de tipo com chaves não vira o estado', () => {
    const meta = stub(`export class A extends LiveComponent<State> {
      static defaultState: { list: string[]; f?: () => void } = { list: [] }
    }`)
    expect(meta?.defaultState).toBe('{ list: [] }')
  })

  it('defaultState que o navegador não consegue montar falha com o arquivo e o motivo', () => {
    expect(() =>
      stub(`import { LIMIT } from './limits'
      export class A extends LiveComponent<State> { static defaultState = { limit: LIMIT } }`),
    ).toThrow(/Sample\.ts.*A\.defaultState.*LIMIT/s)
  })
})

describe('liveStripPlugin', () => {
  it('serverDir aponta para a pasta; o nome do componente vem do import', () => {
    mkdirSync(join(root, 'src/server/live'), { recursive: true })
    mkdirSync(join(root, 'src/client'), { recursive: true })
    writeFileSync(join(root, 'src/server/live/Counter.ts'), `export class Counter extends LiveComponent<State> ${BODY}`)
    const plugin = liveStripPlugin({ serverDir: 'src/server/live' }) as unknown as {
      configResolved(config: object): void
      resolveId(source: string, importer: string): string
    }
    plugin.configResolved({ configFile: join(root, 'vite.config.ts'), root: join(root, 'src/client') })
    const file = plugin.resolveId('@server/live/Counter', join(root, 'src/client/App.tsx'))
    expect(readFileSync(file, 'utf-8')).toContain('count: 0')
  })
})

describe('publicActions copiado para o navegador', () => {
  const withActions = (actions: string) =>
    stub(`export class A extends LiveComponent<S> { static readonly publicActions = ${actions} as const }`)

  it('lista escrita direto', () => {
    expect(withActions(`['a', 'b']`)?.publicActions).toBe(`['a', 'b']`)
  })
  it.each([`[...Base.publicActions, 'b']`, '[ACTION]'])('%s falha no build, com o motivo', (actions) => {
    expect(() => withActions(actions)).toThrow(/A\.publicActions cannot be sent to the browser/)
  })
})

it('componente que usa os campos de outro do mesmo arquivo: o stub leva os dois', () => {
  const base = `export class Base extends LiveComponent<S> {
    static defaultState = { n: 1 }
    static publicActions = ['a'] as const
  }`
  const child = `export class Child extends LiveComponent<S> {
    static defaultState = { ...Base.defaultState, m: 2 }
    static publicActions = [...Base.publicActions, 'b'] as const
  }`
  const file = join(root, 'Both.ts')
  writeFileSync(file, `${base}\n${child}`)
  const code = _internals.buildStub(_internals.extractMeta(file)).replace(/^export /gm, '')
  const [state, actions] = new Function(`${code}\nreturn [Child.defaultState, Child.publicActions]`)()
  expect([state, actions]).toEqual([{ n: 1, m: 2 }, ['a', 'b']])

  writeFileSync(file, `${child}\n${base}`)
  expect(() => _internals.extractMeta(file)).toThrow(/Child\.defaultState cannot be sent to the browser/)
})

describe('publicActions: a lista inteira chega ao navegador (#85)', () => {
  it.each([
    ['partes espalhadas', "[...['a', 'b'], 'c'] as const", ['a', 'b', 'c']],
    ['`as const` dentro', "[...(['a'] as const), ('b' as const)] as const", ['a', 'b']],
    ['colchete em texto e em comentário', "['a', /* ] */ 'b]', // ]\n 'c'] as const", ['a', 'b]', 'c']],
    ['em várias linhas', "[\n    ...(['a'] as const),\n    ...(['b'] as const),\n  ] as const", ['a', 'b']],
  ])('%s', (_name, actions, expected) => {
    const meta = stub(`export class A extends LiveComponent<{}> {
      static componentName = 'A'
      static publicActions = ${actions}
      static defaultState = {}
    }`)
    expect(new Function(`return ${meta?.publicActions}`)()).toEqual(expected)
  })

  it('com o tipo anotado', () => {
    const meta = stub(`export class A extends LiveComponent<{}> {
      static componentName = 'A'
      static publicActions: readonly string[] = ['a', 'b']
    }`)
    expect(meta?.publicActions).toBe("['a', 'b']")
  })
})
