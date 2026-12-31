import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { _internals } from '../../build'

const folder = mkdtempSync(join(tmpdir(), 'live-globals-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

// They exist where the build runs, so the check used to accept them, and the page broke in the browser.
it.each([
  "process.platform === 'win32'",
  "process.env.SECRET ?? ''",
  "Buffer.from('a').length",
  'globalThis.process.platform',
])('defaultState with %s fails the build', (value) => {
  const file = join(folder, 'A.ts')
  writeFileSync(
    file,
    `export class A extends LiveComponent<{ v: unknown }> {
  static componentName = 'A'
  static publicActions = ['x'] as const
  static defaultState = { v: ${value} }
}`,
  )
  expect(() => _internals.extractMeta(file)).toThrow(/A\.defaultState cannot be sent to the browser/)
})
