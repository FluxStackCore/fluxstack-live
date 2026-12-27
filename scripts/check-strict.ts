#!/usr/bin/env bun
// Catraca de tipagem rígida: compila cada pacote com opções além do `strict` e
// falha se houver erro no código-fonte. Os testes ficam de fora.
//
//   bun scripts/check-strict.ts            # todos os pacotes (rode `bun run build` antes)
//   bun scripts/check-strict.ts core react # só alguns

import { existsSync, readdirSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..')
const FLAGS = [
  '--noUncheckedIndexedAccess', // lista[i] pode não existir
  '--exactOptionalPropertyTypes', // campo ausente ≠ campo com undefined
  '--noImplicitOverride',
  '--noImplicitReturns',
]

const wanted = process.argv.slice(2)
const packages =
  wanted.length > 0
    ? wanted
    : readdirSync(join(ROOT, 'packages')).filter((p) => existsSync(join(ROOT, 'packages', p, 'tsconfig.json')))

async function check(pkg: string): Promise<string[]> {
  const proc = Bun.spawn(
    ['bunx', 'tsc', '-p', `packages/${pkg}/tsconfig.json`, '--noEmit', '--pretty', 'false', ...FLAGS],
    {
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'inherit',
    },
  )
  const output = await new Response(proc.stdout).text()
  const exitCode = await proc.exited
  const errors = output.split(/\r?\n/).filter((line) => /error TS\d+/.test(line))
  // Falha sem erro de tipo reconhecível (tsc não rodou, tsconfig inválido): não passar calado.
  if (exitCode !== 0 && errors.length === 0) return [output.trim() || `tsc saiu com código ${exitCode}`]
  return errors.filter((line) => !line.includes('__tests__'))
}

let failed = false
const queue = [...packages]
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let pkg = queue.shift(); pkg !== undefined; pkg = queue.shift()) {
      const errors = await check(pkg)
      console.log(`${errors.length === 0 ? '✓' : '✗'} ${pkg.padEnd(14)} ${errors.length} erro(s)`)
      for (const line of errors) console.log(`    ${line}`)
      if (errors.length > 0) failed = true
    }
  }),
)
process.exit(failed ? 1 : 0)
