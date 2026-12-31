// O estado assinado pertence a quem estava logado: outra pessoa no mesmo
// navegador não pode retomá-lo.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { LiveServer } from '../../server/LiveServer'
import { LiveComponent } from '../../component/LiveComponent'
import { AuthenticatedContext, ANONYMOUS_CONTEXT } from '../../auth/LiveAuthContext'
import type { SignedState } from '../../security/StateSignature'
import type { LiveTransport } from '../../transport/types'
import { createMockWS, spyOnConsole } from '../helpers'

class Notes extends LiveComponent<{ text: string }> {
  static componentName = 'Notes'
  static defaultState = { text: '' }
  static mountFields = ['text'] as const
  static publicActions = [] as const
}

const transport: LiveTransport = { registerWebSocket() {}, registerHttpRoutes() {} }
let server: LiveServer
let consoleSpy: ReturnType<typeof spyOnConsole>

beforeEach(() => {
  consoleSpy = spyOnConsole()
  server = new LiveServer({ transport, components: [Notes] })
})
afterEach(async () => {
  await server.shutdown()
  consoleSpy.restore()
})

function socketOf(id: string | null) {
  const ws = createMockWS()
  ws.data.authContext = id ? new AuthenticatedContext({ id }) : ANONYMOUS_CONTEXT
  return ws
}
async function signedBy(id: string | null) {
  const mounted = await server.registry.mountComponent(socketOf(id), 'Notes', { text: 'particular' })
  if (!mounted.signedState) throw new Error('sem assinatura')
  return mounted.signedState as SignedState
}
const resume = async (signed: Awaited<ReturnType<typeof signedBy>>, id: string | null) =>
  server.registry.rehydrateComponent('antigo', 'Notes', signed, socketOf(id))

describe('dono do estado assinado', () => {
  it('a mesma pessoa retoma, sem o dono vazar para o estado', async () => {
    const result = await resume(await signedBy('ana'), 'ana')
    expect(result.success).toBe(true)
    expect(server.registry.getComponent(result.newComponentId ?? '')?.getSerializableState()).toEqual({
      text: 'particular',
    })
  })

  it.each([
    ['outra pessoa', 'bia'],
    ['alguém sem login', null],
  ])('%s é recusada', async (_nome, id) => {
    const result = await resume(await signedBy('ana'), id)
    expect(result).toMatchObject({ success: false, code: 'INVALID_STATE' })
  })

  it('continua do dono depois de retomado', async () => {
    const ws = socketOf('ana')
    const sent: string[] = []
    ws.send = (d) => {
      if (typeof d === 'string') sent.push(d)
    }
    await server.registry.rehydrateComponent('antigo', 'Notes', await signedBy('ana'), ws)
    await new Promise((r) => setTimeout(r, 20))
    const signed = sent
      .flatMap((d) => {
        const m: unknown = JSON.parse(d)
        return Array.isArray(m) ? m : [m]
      })
      .find((m) => m.type === 'STATE_REHYDRATED').payload.signedState
    expect((await resume(signed, 'bia')).success).toBe(false)
  })

  it('estado feito antes do login pode ser retomado depois dele', async () => {
    expect((await resume(await signedBy(null), 'ana')).success).toBe(true)
  })
})
