// signatureReader: o cliente nunca guarda uma assinatura que não confere com o texto dela (#60).
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SignedState, WebSocketResponse } from '@fluxstack/live'
import { signatureReader } from '../signature'
import type { SignaturePatchesPayload } from '../protocol'

const signed = (version: number, data: string, extra: Partial<SignedState> = {}): SignedState => ({
  data,
  signature: `s${version}`,
  timestamp: version,
  version,
  componentId: 'c1',
  compressed: false,
  encrypted: false,
  ...extra,
})
const message = (payload: unknown): WebSocketResponse => ({ type: 'STATE_SIGNATURE', componentId: 'c1', payload })
/** Troca os dois primeiros caracteres do texto `base`. */
const patch = (version: number, start: string, over = version - 1) =>
  message({
    patch: { base: `s${over}`, ops: [start, [2, 4]], len: 6, timestamp: version, version, signature: `s${version}` },
  })

function screen(current: SignedState | null, save: (s: SignedState, large: boolean) => boolean = () => true) {
  const answers: SignaturePatchesPayload[] = []
  const reader = signatureReader((payload) => answers.push(payload))
  const view = {
    current,
    answers,
    reader,
    receive: (msg: WebSocketResponse) =>
      reader.read(msg, view.current, (next, large) => {
        view.current = next
        return save(next, large)
      }),
  }
  return view
}

afterEach(() => vi.useRealTimers())

describe('signatureReader', () => {
  it('remonta a assinatura inteira a partir do remendo', () => {
    const view = screen(signed(1, 'aa1234'))
    view.receive(patch(2, 'bb'))
    expect(view.current).toEqual(signed(2, 'bb1234'))
    view.receive(patch(3, 'cc'))
    expect(view.current).toEqual(signed(3, 'cc1234'))
    expect(view.answers).toEqual([])
  })

  it('remendo perdido: não guarda nada errado e pede a inteira uma vez só', () => {
    const view = screen(signed(1, 'aa1234'))
    view.receive(patch(3, 'cc'))
    view.receive(patch(4, 'dd'))
    expect(view.current).toEqual(signed(1, 'aa1234'))
    expect(view.answers).toEqual([{ accept: true, resend: true }])

    view.receive(message({ signedState: signed(5, 'H4s', { compressed: true }) }))
    expect(view.current?.version).toBe(5)
    // Perdeu de novo, depois de recuperada: pede de novo.
    view.receive(patch(7, 'ee'))
    expect(view.answers).toHaveLength(2)
  })

  it('remendos fora de ordem: o segundo não entra sobre o primeiro', () => {
    const view = screen(signed(1, 'aa1234'))
    view.receive(patch(3, 'cc'))
    view.receive(patch(2, 'bb'))
    expect(view.current).toEqual(signed(2, 'bb1234'))
    expect(view.answers).toEqual([{ accept: true, resend: true }])
  })

  it('o pedido que não teve resposta é repetido', () => {
    vi.useFakeTimers()
    const view = screen(signed(1, 'aa1234'))
    view.receive(patch(3, 'cc'))
    vi.advanceTimersByTime(4999)
    view.receive(patch(4, 'dd'))
    expect(view.answers).toHaveLength(1)
    vi.advanceTimersByTime(1)
    view.receive(patch(5, 'ee'))
    expect(view.answers).toHaveLength(2)
  })

  it('remendo malformado, ou sobre um texto comprimido, não é aplicado', () => {
    const good = { base: 's1', ops: ['bb', [2, 4]], len: 6, timestamp: 2, version: 2, signature: 's2' }
    for (const bad of [
      { ...good, ops: 'bb' },
      { ...good, ops: ['bb', [2]] },
      { ...good, ops: ['bb', ['2', 4]] },
      { ...good, ops: ['bb', null] },
      { ...good, len: 7 },
      { ...good, ops: ['bb', [2, 400]], len: 402 },
      { ...good, signature: undefined },
      { ...good, version: '2' },
    ]) {
      const view = screen(signed(1, 'aa1234'))
      view.receive(message({ patch: bad }))
      expect(view.current, JSON.stringify(bad)).toEqual(signed(1, 'aa1234'))
      expect(view.answers).toEqual([{ accept: true, resend: true }])
    }
    for (const current of [null, signed(1, 'aa1234', { compressed: true })]) {
      const view = screen(current)
      view.receive(message({ patch: good }))
      expect(view.current).toBe(current)
    }
  })

  it('só responde quando o servidor oferece, e uma vez por montagem', () => {
    const view = screen(null)
    view.receive(message({ signedState: signed(1, 'H4s', { compressed: true }) }))
    expect(view.answers).toEqual([])
    const offer = message({ signedState: signed(2, 'H4s', { compressed: true }), patches: true })
    view.receive(offer)
    view.receive(offer)
    expect(view.answers).toEqual([{ accept: true }])
    view.reader.arrived()
    view.receive(offer)
    expect(view.answers).toEqual([{ accept: true }, { accept: true }])
  })

  it('o navegador não guarda o texto sem compressão: fica com o comprimido da mesma mensagem e não aceita mais', () => {
    const saved: SignedState[] = []
    const view = screen(null, (next, large) => {
      if (large) return false
      saved.push(next)
      return true
    })
    const packed = signed(2, 'H4s', { compressed: true })
    view.receive(message({ signedState: packed, plain: { data: 'aa1234', signature: 'p2' } }))
    expect(saved).toEqual([packed])
    expect(view.current).toEqual(packed)
    expect(view.answers).toEqual([{ accept: false }])
    view.reader.arrived()
    view.receive(message({ signedState: packed, patches: true }))
    expect(view.answers).toEqual([{ accept: false }])
  })

  it('o navegador encheu no meio dos remendos: pede a inteira, para gravar a comprimida', () => {
    let full = false
    const view = screen(signed(1, 'aa1234'), () => !full)
    view.receive(patch(2, 'bb'))
    full = true
    view.receive(patch(3, 'cc'))
    expect(view.answers).toEqual([{ accept: false, resend: true }])
    // Na memória fica a mais nova: uma queda sem recarregar a página não perde nada.
    expect(view.current).toEqual(signed(3, 'cc1234'))
  })
})
