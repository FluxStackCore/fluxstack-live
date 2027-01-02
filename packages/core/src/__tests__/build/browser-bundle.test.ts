// O corpo de uma action não pode chegar ao navegador, seja qual for o caminho do import.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { build, type Plugin } from 'vite'
import { liveStripPlugin } from '../../build/index'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'live-bundle-')))
const files: Record<string, string> = {
  'app/server/live/Account.ts': `class LiveComponent {}
    export class Account extends LiveComponent {
      static componentName = 'Account'
      static defaultState = { n: 0 }
      static publicActions = ['pay'] as const
      pay() { return 'SERVER_CODE' }
    }`,
  'app/server/live/limits.ts': `export const MAX = 'LIMIT_10'`,
  'app/shared/components.ts': `export { Account } from '@server/live/Account'`,
  'app/shared/relative.ts': `export { Account } from '../server/live/Account'`,
  'app/shared/limits.ts': `export { MAX } from '@server/live/limits'`,
  'app/client/src/direct.ts': `import { Account } from '@server/live/Account'; console.log(Account)`,
  'app/client/src/relative.ts': `import { Account } from '../../server/live/Account'; console.log(Account)`,
  'app/client/src/shared.ts': `import { Account } from '../../shared/components'; console.log(Account)`,
  'app/client/src/shared-relative.ts': `import { Account } from '../../shared/relative'; console.log(Account)`,
  'server/live/Outside.ts': `import { LiveComponent } from '@fluxstack/live'
    export class Outside extends LiveComponent { static componentName = 'Outside'; pay() { return 'SERVER_CODE' } }`,
  'app/client/src/outside.ts': `import { Outside } from '../../../server/live/Outside'; console.log(Outside)`,
  'app/client/src/outside-type.ts': `import type { Outside } from '../../../server/live/Outside'; export const a = (x: Outside) => x; console.log('OK')`,
  'app/client/src/limits.ts': `import { MAX } from '../../shared/limits'; console.log(MAX)`,
}

beforeAll(() => {
  vi.stubEnv('VITEST', '')
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), source)
  }
})
afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

/** Resolve depois do liveStripPlugin, como o vite-tsconfig-paths. */
const tsconfigPaths: Plugin = {
  name: 'paths',
  resolveId: (source) => (source.startsWith('@server/') ? join(root, 'app/server', `${source.slice(8)}.ts`) : null),
}

async function bundle(entry: string, { alias = false, ssr = false } = {}): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    root: join(root, 'app/client'),
    resolve: { alias: alias ? { '@server': join(root, 'app/server') } : {} },
    plugins: [liveStripPlugin({ serverDir: join(root, 'app/server/live') }), tsconfigPaths],
    build: { write: false, ssr, rollupOptions: { input: join(root, 'app/client/src', `${entry}.ts`) } },
  })
  const { output } = (Array.isArray(result) ? result[0] : result) as { output: { code?: string }[] }
  return output.map((chunk) => chunk.code ?? '').join('')
}

describe('pacote do navegador', () => {
  it.each([
    ['import direto', 'direct', false],
    ['import direto com resolve.alias', 'direct', true],
    ['caminho relativo', 'relative', false],
    ['pasta compartilhada', 'shared', false],
    ['pasta compartilhada com resolve.alias', 'shared', true],
    ['pasta compartilhada com caminho relativo', 'shared-relative', false],
  ])('%s: só o stub', async (_name, entry, alias) => {
    const code = await bundle(entry, { alias })
    expect(code).toContain('Account')
    expect(code).not.toContain('SERVER_CODE')
  })

  it('arquivo sem componente continua sendo ele mesmo', async () => {
    expect(await bundle('limits')).toContain('LIMIT_10')
  })

  it('componente fora da pasta conhecida: o build para e diz a opção; só o tipo passa', async () => {
    await expect(bundle('outside')).rejects.toThrow(/Outside\.ts is server code[\s\S]*serverDir: '/)
    expect(await bundle('outside-type')).toContain('OK')
  })

  it('no servidor, a pasta compartilhada continua com a classe de verdade', async () => {
    expect(await bundle('shared', { ssr: true })).toContain('SERVER_CODE')
  })
})
