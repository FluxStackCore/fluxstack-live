// A assinatura cobre o texto, e não `compressed` nem `encrypted`: trocá-los não pode mudar o que o texto diz.
import { gzipSync } from 'zlib'
import { expect, it } from 'vitest'
import { StateSignatureManager } from '../../security/StateSignature'

const secret = 'x'.repeat(32)
const big = { __componentName: 'Notes', text: 'abc '.repeat(1000) }

/** Um estado em que a primeira chave, escolhida pelo usuário, é um gzip em base64 de outro estado. */
function withForgedKey(manager: StateSignatureManager, pad: string) {
  const forged = gzipSync('{"role":"admin","__componentName":"Notes"}').toString('base64').replace(/=+$/, '')
  return manager.signState('c', { [forged + pad]: 1, __componentName: 'Notes' }, 1, { compress: false })
}

it.each(['', 'A', 'AA', 'AAA', 'AAAA'])('um JSON assinado não é lido como comprimido (%j)', (pad) => {
  const manager = new StateSignatureManager({ secret })
  const signed = withForgedKey(manager, pad)
  expect(manager.extractData(signed)).toMatchObject({ __componentName: 'Notes' })
  expect(() => manager.extractData({ ...signed, compressed: true })).toThrow('Malformed compressed state')
})

it('nem quando o estado está cifrado', () => {
  const manager = new StateSignatureManager({ secret, encryptionEnabled: true })
  const signed = withForgedKey(manager, '')
  expect(() => manager.extractData({ ...signed, compressed: true })).toThrow('Malformed compressed state')
  expect(() => manager.extractData({ ...signed, data: `${signed.data}:${signed.nonce}` })).toThrow('Malformed')
  expect(() => manager.extractData({ ...signed, encrypted: false })).toThrow()
})

it.each([{}, { encryptionEnabled: true }])('o que o servidor assina continua abrindo (%j)', (config) => {
  const manager = new StateSignatureManager({ secret, ...config })
  for (const compress of [true, false]) {
    const signed = manager.signState('c', big, 1, { compress })
    expect(signed.compressed).toBe(compress)
    expect(manager.validateState(signed).valid).toBe(true)
    expect(manager.extractData(signed)).toEqual(big)
  }
})
