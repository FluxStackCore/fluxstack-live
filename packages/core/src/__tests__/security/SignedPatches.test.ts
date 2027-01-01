// O que o servidor guarda e quando manda o remendo (#60). O caminho inteiro, com os clientes, está em
// __tests__/integration/signature-patches.test.ts.
import { afterEach, describe, expect, it } from 'vitest'
import { SIGNED_PATCHES_LIMITS, SignedPatches, type SignatureRenewal } from '../../security/SignedPatches'
import { StateSignatureManager } from '../../security/StateSignature'

const manager = new StateSignatureManager({ secret: 'segredo-de-teste-dos-remendos-32ch' })
afterEach(() => manager.shutdown())

const list = (n: number, salt = 0) => ({
  items: Array.from({ length: n }, (_, id) => ({
    id,
    text: `item ${id} ${((id + 1 + salt) * 2654435761) >>> 0} ${((id + 7 + salt) * 40503) >>> 0}`,
  })),
  title: '',
})
type State = ReturnType<typeof list>

function renewer(patches: SignedPatches, id = 'c1', owner: unknown = 'ana') {
  let version = 0
  return (state: State): SignatureRenewal => {
    const signed = manager.signState(id, state, ++version, { compress: false, backup: false })
    return patches.renew(id, owner, signed, () => manager.compressSigned(signed))
  }
}
const sizeOf = (renewal: SignatureRenewal) => Buffer.byteLength(JSON.stringify(renewal))
/** Renova com uma mudança pequena por vez até o primeiro remendo. */
function untilPatch(renew: (state: State) => SignatureRenewal, state: State) {
  for (let i = 0; i < 50; i++) {
    state.title = `mudança ${i}`
    const renewal = renew(state)
    if ('patch' in renewal) return i
  }
  throw new Error('nenhum remendo')
}

describe('SignedPatches: o que vai no fio', () => {
  it('o texto sem compressão só vai depois que os remendos já teriam poupado o tamanho dele', () => {
    const renew = renewer(new SignedPatches())
    const state = list(500)
    const text = Buffer.byteLength(JSON.stringify(JSON.stringify(state)))
    let whole = 0
    for (let i = 0; i < 50; i++) {
      state.title = `mudança ${i}`
      const renewal = renew(state)
      if ('patch' in renewal) throw new Error('remendo sem o texto antes')
      expect(renewal.signedState.compressed).toBe(true)
      if (renewal.plain) {
        expect(whole).toBeGreaterThanOrEqual(text)
        return
      }
      whole += sizeOf(renewal)
    }
    throw new Error('o texto nunca foi')
  })

  it('estado que muda inteiro a cada vez custa o mesmo que sem a opção', () => {
    const renew = renewer(new SignedPatches())
    for (let i = 0; i < 20; i++) {
      const renewal = renew(list(300, i * 1000))
      if ('patch' in renewal) throw new Error('remendo maior do que a mensagem inteira')
      expect(renewal.plain).toBeUndefined()
      expect(renewal.signedState.compressed).toBe(true)
    }
  })

  it('uma troca grande no meio dos remendos volta à mensagem inteira', () => {
    const renew = renewer(new SignedPatches())
    const state = list(500)
    untilPatch(renew, state)
    const big = renew(list(500, 99_999))
    expect('patch' in big).toBe(false)
    const next = renew({ ...list(500, 99_999), title: 'x' })
    // O cliente ficou com o texto comprimido: não há onde aplicar um remendo.
    expect('patch' in next).toBe(false)
  })

  it('estado pequeno vai como sempre e nada é guardado', () => {
    const patches = new SignedPatches()
    const renew = renewer(patches)
    for (let i = 0; i < 5; i++) {
      expect(renew({ items: [], title: `${i}` })).toEqual({
        signedState: expect.objectContaining({ compressed: false, version: i + 1 }),
      })
    }
    expect(patches.usage).toEqual({ components: 0, bytes: 0 })
  })

  it('texto maior do que a retomada pode levar vai comprimido, mesmo depois de remendos', () => {
    const patches = new SignedPatches({ ...SIGNED_PATCHES_LIMITS, maxTextBytes: 60_000 })
    const renew = renewer(patches)
    const state = list(500)
    untilPatch(renew, state)
    const grown = renew({ ...state, title: 'y'.repeat(60_000) })
    expect(grown).toEqual({ signedState: expect.objectContaining({ compressed: true }) })
    expect(patches.usage.components).toBe(0)
  })
})

describe('SignedPatches: o que fica no servidor', () => {
  it('guarda menos de um sexto do estado', () => {
    const patches = new SignedPatches()
    const state = list(1000)
    renewer(patches)(state)
    const size = JSON.stringify(state).length
    expect(size).toBeGreaterThan(40_000)
    expect(patches.usage.components).toBe(1)
    expect(patches.usage.bytes).toBeLessThan(size / 6)
  })

  it('a cota é por pessoa: quem passa dela recebe a mensagem de sempre, e os outros seguem', () => {
    const one = new SignedPatches()
    renewer(one)(list(500))
    const maxBytesPerOwner = Math.floor(one.usage.bytes * 2.5)
    const patches = new SignedPatches({ ...SIGNED_PATCHES_LIMITS, maxBytesPerOwner })

    for (let i = 0; i < 10; i++) renewer(patches, `ana-${i}`, 'ana')(list(500))
    expect(patches.usage.components).toBe(2)
    expect(patches.usage.bytes).toBeLessThanOrEqual(maxBytesPerOwner)
    const refused = renewer(patches, 'ana-9', 'ana')
    for (let i = 0; i < 20; i++) expect('patch' in refused(list(500))).toBe(false)

    renewer(patches, 'bia-1', 'bia')(list(500))
    expect(patches.usage.components).toBe(3)
    // Renovar o mesmo componente não conta duas vezes, e sair devolve a cota.
    patches.forget('ana-0')
    renewer(patches, 'ana-9', 'ana')(list(500))
    expect(patches.usage.components).toBe(3)
    for (const id of ['ana-1', 'ana-9', 'bia-1']) patches.forget(id)
    expect(patches.usage).toEqual({ components: 0, bytes: 0 })
  })

  it('o que parou de mudar é esquecido; o que muda fica', () => {
    let now = 0
    const patches = new SignedPatches(SIGNED_PATCHES_LIMITS, () => now)
    renewer(patches, 'parado')(list(200))
    now = 50_000
    renewer(patches, 'ativo')(list(200))
    now = 60_000
    patches.sweep(60_000)
    expect(patches.usage.components).toBe(1)
    now = 110_000
    patches.sweep(60_000)
    expect(patches.usage).toEqual({ components: 0, bytes: 0 })
  })
})
