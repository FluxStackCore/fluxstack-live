// The stub folder is shared: a build may run while the dev server, or another build, reads the same files.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { liveStripPlugin } from '../../build'

const root = mkdtempSync(join(tmpdir(), 'live-stubs-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'app/server/live'), { recursive: true })
mkdirSync(join(root, 'app/client/src'), { recursive: true })
writeFileSync(
  join(root, 'app/server/live/Counter.ts'),
  `import { LiveComponent } from '@fluxstack/live'
export class Counter extends LiveComponent<{ count: number }> {
  static componentName = 'Counter'
  static defaultState = { count: 0 }
  static publicActions = ['add'] as const
}
`,
)
const stub = join(root, 'app/client/.live-stubs/Counter.js')

/** A Vite process of an SPA project: `load` is what happens when a screen imports the component. */
function start() {
  const plugin = liveStripPlugin() as unknown as {
    configResolved(config: object): void
    resolveId(this: object, source: string, importer: string): string | null
    buildEnd?(): void
  }
  plugin.configResolved({ root: join(root, 'app/client'), configFile: join(root, 'vite.config.ts') })
  const load = () => plugin.resolveId.call({}, '@server/live/Counter', join(root, 'app/client/src/App.tsx'))
  return { load, end: () => plugin.buildEnd?.() }
}

it('a build that ends does not take the stubs of a running dev server', () => {
  const dev = start()
  dev.load()
  const build = start()
  build.load()
  build.end()
  expect(existsSync(stub)).toBe(true)
})

it('a stub deleted by hand comes back on the next import', () => {
  const dev = start()
  dev.load()
  const content = readFileSync(stub, 'utf-8')
  rmSync(join(root, 'app/client/.live-stubs'), { recursive: true })
  dev.load()
  expect(readFileSync(stub, 'utf-8')).toBe(content)
})
