import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { expressLive, live } from '../index'

let server: Server | undefined
afterEach(() => {
  server?.closeAllConnections()
  server?.close()
})

/** Endereço do SSE sem `authorizeHttp`: 404 = transporte desligado. */
async function check(httpServer: Server) {
  server = httpServer
  if (!httpServer.listening) await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
  const status = async (path: string) => {
    const response = await fetch(base + path)
    await response.body?.cancel()
    return response.status
  }
  await expect.poll(() => status('/api/live/sse')).toBe(200)
  expect(await status('/api/live/http')).toBe(200)
  expect(await status('/live-client.js')).toBe(200)
}

describe('atalhos do Express', () => {
  it('expressLive aceita sse e http, e serve o cliente do navegador', async () => {
    const { httpServer } = await expressLive(express(), { sse: true, http: true })
    await check(httpServer)
  })

  it('live() aceita sse e http, e serve o cliente do navegador', async () => {
    const app = express()
    app.use(live(app, { sse: true, http: true }))
    const httpServer = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => httpServer.once('listening', resolve))
    await check(httpServer)
  })
})
