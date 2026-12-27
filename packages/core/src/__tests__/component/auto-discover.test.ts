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
})
