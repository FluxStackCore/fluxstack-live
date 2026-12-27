import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComponentRegistry } from '../../component/ComponentRegistry'

const folder = mkdtempSync(join(tmpdir(), 'live-discover-'))
const discover = async (path: string) => {
  const registered: string[] = []
  const registry = Object.assign(Object.create(ComponentRegistry.prototype), {
    registerComponentClass: (name: string) => registered.push(name),
  }) as ComponentRegistry
  await registry.autoDiscoverComponents(path)
  return registered
}
afterEach(() => vi.restoreAllMocks())

describe('autoDiscoverComponents', () => {
  it('aceita pasta relativa e avisa qual arquivo não carregou', async () => {
    writeFileSync(join(folder, 'Good.js'), `export class Good { static componentName = 'Good' }`)
    writeFileSync(join(folder, 'Broken.js'), `throw new Error('faltou a variável X')`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await discover(folder)).toEqual(['Good'])
      expect(error.mock.calls.flat().join(' ')).toMatch(/Broken\.js.*faltou a variável X/s)
      const local = relative(process.cwd(), folder)
      if (!/^[A-Z]:/i.test(local)) expect(await discover(local)).toEqual(['Good'])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('não carrega testes que ficam ao lado dos componentes', async () => {
    const mixed = mkdtempSync(join(tmpdir(), 'live-discover-'))
    writeFileSync(join(mixed, 'Good.js'), `export class Good { static componentName = 'Good' }`)
    for (const name of ['Good.test.js', 'Good.spec.js'])
      writeFileSync(join(mixed, name), `throw new Error('é um teste')`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await discover(mixed)).toEqual(['Good'])
      expect(error).not.toHaveBeenCalled()
    } finally {
      rmSync(mixed, { recursive: true, force: true })
    }
  })
})
