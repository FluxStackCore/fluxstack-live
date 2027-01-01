// A cast ends where its type ends (issue #69). The stubs are compared by value: what is left of a
// type cut too early is often valid JavaScript, such as `"idle" | "queued"`, which is 0.

import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import ts from 'typescript'
import { _internals } from '../../build/index'

const evaluate = (js: string): unknown => new Function(`return (${js}\n)`)()
const stripped = (source: string) => evaluate(_internals.stripAsCasts(source))

/** What TypeScript itself leaves of the expression. */
function compiled(source: string): unknown {
  const { outputText } = ts.transpileModule(`const value = (${source}\n)`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  })
  return new Function(`${outputText}\nreturn value`)()
}

describe('a union broken over lines (issue #69)', () => {
  it('the component formatted by Prettier keeps its value in the stub', () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-stub-'))
    const file = join(dir, 'Jobs.ts')
    writeFileSync(
      file,
      `
export class Jobs extends LiveComponent<typeof Jobs.defaultState> {
  static componentName = "Jobs";
  static publicActions = [] as const;
  static updatableFields = ["status"] as const;
  static defaultState = {
    name: "nightly",
    status: "idle" as
      | "idle"
      | "queued" // waiting, or } paused
      | "running"
      /* the | end */
      | "cancelled",
  };
}
`,
    )
    try {
      const [meta] = _internals.extractMeta(file)
      expect(evaluate(meta!.defaultState)).toEqual({ name: 'nightly', status: 'idle' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['null', `{ s: null as\n | 'a'\n | 'b'\n | null, t: 1 }`, { s: null, t: 1 }],
    ['last field, no comma', `{ s: 'a' as\n | 'a'\n | 'b'\n }`, { s: 'a' }],
    ['comments between the members', `{ s: 'a' as\n | 'a' // one, two\n /* | 'x', */ | 'b', t: 1 }`, { s: 'a', t: 1 }],
    ['the bar at the end of the line', `{ s: 'a' as 'a' |\n 'b', t: 1 }`, { s: 'a', t: 1 }],
  ])('%s', (_, source, expected) => {
    expect(stripped(source)).toEqual(expected)
  })
})

describe('what comes right after a cast is kept (issue #69)', () => {
  it.each([
    ['end of an array', `{ list: [{ k: 1 } as Item, { k: 2 } as Item] }`, { list: [{ k: 1 }, { k: 2 }] }],
    ['end of parentheses', `{ total: (1 as number) + 1, other: 2 }`, { total: 2, other: 2 }],
    ['ternary', `{ a: true ? 1 as number : 2, b: 3 }`, { a: 1, b: 3 }],
    ['operator', `{ a: 1 as number + 1, b: null as X || 5, c: 1 as any && 2 }`, { a: 2, b: 5, c: 2 }],
    ['end of the line, no comma', `{ a: { b: [1] } as const\n }`, { a: { b: [1] } }],
    ['text with " as "', `{ a: 'x as y' as string, /* as z */ b: \`1 as z\` }`, { a: 'x as y', b: '1 as z' }],
  ])('%s', (_, source, expected) => {
    expect(stripped(source)).toEqual(expected)
  })
})

describe('the same value as TypeScript', () => {
  const types = [
    'const',
    'number',
    'Situação',
    'Ns.Item',
    'Ns\n  .Item',
    'Item[]',
    'Item [][]',
    'Box <string>',
    "'a' | 'b'",
    "\n  | 'a'\n  | 'b'\n  | null",
    'A\n  & B\n  & {}',
    "'} as ]'",
    '`a${string}`',
    '-1 | 1.5',
    '1e-7',
    "Record<string, { a: 'x' }>",
    'Array<\n  { id: string }\n  | null\n>',
    '[string, number][]',
    '{ a: 1; b: [2] }["a"]',
    '(() => void) | null',
    '() => void',
    '((x: number) => string)\n  | null',
    '<T>(x: T) => T | null',
    'new (x: number) => Item',
    'abstract new () => Item',
    '(x: unknown) => x is string',
    '(x: unknown) => asserts x is string',
    'keyof typeof X',
    "(typeof list)[number]['key']",
    "import('./x').Item<string>[]",
    'readonly string[]',
    "T extends string ? 'a' : 'b'",
    'T extends (infer U)[]\n  ? U\n  : T extends () => infer R\n    ? R\n    : never',
    'unknown as Item',
  ]
  const positions = [
    (cast: string) => `{ a: ${cast}, b: 2 }`,
    (cast: string) => `{ a: ${cast}\n}`,
    (cast: string) => `{ a: ${cast} }`,
    (cast: string) => `{ a: ${cast}\n, b: 2 }`,
    (cast: string) => `{ a: ${cast} // c, d\n , b: 2 }`,
    (cast: string) => `{ a: [${cast}, ${cast}] }`,
    (cast: string) => `{ a: (${cast}), b: 2 }`,
    (cast: string) => `{ a: [(${cast})] as unknown[], b: 2 }`,
    (cast: string) => `{ a: true ? ${cast} : 2, b: 2 }`,
    (cast: string) => `{ a: { c: ${cast} } as\n | X\n | Y, b: 2 }`,
  ]

  it.each(types)('as %s', (type) => {
    for (const position of positions) {
      const source = position(`'v' as ${type}`)
      expect(stripped(source), source).toEqual(compiled(source))
    }
  })
})
