// Um componente pode herdar de uma base do próprio projeto (`class Painel extends PainelBase`).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { _internals, generateLiveComponentsFile } from '../../build'

const folder = mkdtempSync(join(tmpdir(), 'live-base-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const PANEL = `import { Base, type BaseState } from './Base'
export class Panel extends Base<{ rows: string[] } & BaseState> {
  static override componentName = 'Panel'
  static defaultState = { rows: [] }
  private secret() { return db.query('select 1') }
}
export class Helper extends Map<string, number> {}
`

describe('componente que herda de uma base do projeto', () => {
  it('entra no registro de produção; a base e as outras classes, não', () => {
    writeFileSync(join(folder, 'Base.ts'), 'export abstract class Base<T> extends LiveComponent<T> {}')
    writeFileSync(join(folder, 'Panel.ts'), PANEL)
    writeFileSync(
      join(folder, 'Panel.test.ts'),
      `export class Fake extends LiveComponent { static componentName = 'Fake' }`,
    )
    const outFile = join(folder, 'out.ts')
    expect(generateLiveComponentsFile({ componentsDir: folder, outFile })).toBe(1)
    expect(readFileSync(outFile, 'utf-8')).toContain('import { Panel } from "./Panel"')
  })

  it('pasta apagada: o registro antigo não continua importando os arquivos dela', () => {
    const outFile = join(folder, 'registro.ts')
    const componentsDir = join(folder, 'apagada')
    expect(generateLiveComponentsFile({ componentsDir, outFile })).toBe(-1)
    expect(existsSync(outFile)).toBe(false)
    writeFileSync(outFile, 'import { Panel } from "./Panel"\nexport const liveComponentClasses = [Panel]\n')
    expect(generateLiveComponentsFile({ componentsDir, outFile })).toBe(-1)
    expect(readFileSync(outFile, 'utf-8')).not.toContain('Panel')
    expect(readFileSync(outFile, 'utf-8')).toContain('export const liveComponentClasses = [')
  })

  it('no navegador vira só nome e estado: o código do servidor não vai junto', () => {
    writeFileSync(join(folder, 'Panel.ts'), PANEL)
    const metas = _internals.extractMeta(join(folder, 'Panel.ts'))
    expect(metas.map(({ className }) => className)).toEqual(['Panel'])
    expect(_internals.buildStub(metas)).not.toContain('db.query')
  })
})
