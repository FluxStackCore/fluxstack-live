import { it, expect } from 'vitest'
import { startServer } from './harness'

it('PING recebe PONG, sem componentId e só com o requestId que veio (clientes 0.10 ignoram)', async () => {
  const app = await startServer()
  const client = await app.connect()
  await client.send({ type: 'PING' })
  await client.send({ type: 'PING', requestId: 'r1' })
  expect(client.received.slice(1)).toEqual([{ type: 'PONG' }, { type: 'PONG', requestId: 'r1' }])
  await app.server.shutdown()
})
