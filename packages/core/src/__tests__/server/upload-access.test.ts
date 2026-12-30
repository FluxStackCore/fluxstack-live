// Quem pode enviar arquivos, e quanto: só um componente montado que declare `static upload`.
import { describe, expect, it } from 'vitest'
import { LiveComponent } from '../../component/LiveComponent'
import { FileUploadManager, type FileUploadConfig } from '../../upload/FileUploadManager'
import { startServer } from './harness'

class Avatar extends LiveComponent<{ url: string }> {
  static componentName = 'Avatar'
  static defaultState = { url: '' }
  static upload = { maxSize: 1000, types: ['image/*'] }
}

class Files extends LiveComponent<{ url: string }> {
  static componentName = 'Files'
  static defaultState = { url: '' }
  static upload = true
}

class Plain extends LiveComponent<{ n: number }> {
  static componentName = 'Plain'
  static defaultState = { n: 0 }
}

async function setup(fileUpload: FileUploadConfig = {}) {
  const { server, connect } = await startServer({ components: [Avatar, Files, Plain], fileUpload })
  async function client() {
    const c = await connect()
    let n = 0
    const start = async (componentId?: string, file: object = {}) => {
      const uploadId = `${c.ws.data.connectionId}-${n++}`
      await c.send({
        type: 'FILE_UPLOAD_START',
        componentId,
        uploadId,
        filename: 'a.txt',
        fileType: 'text/plain',
        fileSize: 100,
        requestId: uploadId,
        ...file,
      })
      return c.received.find((m) => m.requestId === uploadId)
    }
    return { ...c, start }
  }
  return { server, client }
}

describe('quem pode enviar', () => {
  it('sem componente montado nesta conexão é recusado', async () => {
    const { client } = await setup()
    const [a, b] = [await client(), await client()]
    const id = await a.mount('Files')

    expect(await b.start()).toMatchObject({ success: false, code: 'COMPONENT_NOT_FOUND' })
    expect(await b.start('')).toMatchObject({ success: false, code: 'COMPONENT_NOT_FOUND' })
    expect(await b.start(id)).toMatchObject({ success: false, code: 'COMPONENT_NOT_FOUND' })
    expect(await a.start(id)).toMatchObject({ success: true })
  })

  it('classe sem `static upload` é recusada, e o erro diz o que declarar', async () => {
    const { client } = await setup()
    const c = await client()
    const reply = await c.start(await c.mount('Plain'))
    expect(reply).toMatchObject({ success: false, code: 'UPLOAD_DENIED' })
    expect(reply.error).toContain("'Plain'")
    expect(reply.error).toContain('static upload = true')
  })

  it('respeita maxSize e types do componente', async () => {
    const { client } = await setup()
    const c = await client()
    const id = await c.mount('Avatar')
    expect(await c.start(id)).toMatchObject({ success: false, code: 'UPLOAD_DENIED' })
    const png = { filename: 'a.png', fileType: 'image/png' }
    expect(await c.start(id, { ...png, fileSize: 1001 })).toMatchObject({ success: false, code: 'UPLOAD_DENIED' })
    expect(await c.start(id, png)).toMatchObject({ success: true })
  })
})

describe('cotas', () => {
  it('reconectar não zera a cota de quem não fez login', async () => {
    const { client } = await setup({ maxBytesPerIp: 250 })
    for (let i = 0; i < 2; i++) {
      const c = await client()
      expect(await c.start(await c.mount('Files'))).toMatchObject({ success: true })
      await c.close()
    }
    const c = await client()
    expect(await c.start(await c.mount('Files'))).toMatchObject({ success: false, code: 'RATE_LIMITED' })
  })

  it('limita os uploads em andamento por cliente, no servidor e em bytes', async () => {
    const attempts = async (config: FileUploadConfig) => {
      const { client } = await setup(config)
      const results: boolean[] = []
      for (let i = 0; i < 3; i++) {
        const c = await client()
        results.push((await c.start(await c.mount('Files'))).success)
      }
      return results
    }
    expect(await attempts({ maxActiveUploadsPerClient: 2 })).toEqual([true, true, false])
    expect(await attempts({ maxActiveUploads: 2 })).toEqual([true, true, false])
    expect(await attempts({ maxActiveBytes: 250 })).toEqual([true, true, false])
  })

  it('pedidos simultâneos não passam juntos pela mesma cota', async () => {
    const { client } = await setup({ maxBytesPerIp: 250 })
    const c = await client()
    const id = await c.mount('Files')
    const replies = await Promise.all([c.start(id), c.start(id), c.start(id)])
    expect(replies.filter((r) => r.success)).toHaveLength(2)
  })

  const manager = (config: FileUploadConfig) => new FileUploadManager(config)
  const file = (uploadId: string) => ({
    type: 'FILE_UPLOAD_START' as const,
    componentId: 'c',
    uploadId,
    filename: 'a.txt',
    fileType: 'text/plain',
    fileSize: 5,
  })

  it('endereços do mesmo /64 IPv6 dividem a cota', async () => {
    const m = manager({ maxBytesPerIp: 5 })
    const from = async (id: string, remoteAddress: string) =>
      (await m.startUpload(file(id), undefined, id, { remoteAddress })).success
    expect(await from('a', '2001:db8:0:1::1')).toBe(true)
    expect(await from('b', '2001:db8:0:1:ffff:1:2:3')).toBe(false)
    expect(await from('c', '2001:db8:0:2::1')).toBe(true)
    expect(await from('d', '::ffff:10.0.0.1')).toBe(true)
    expect(await from('e', '10.0.0.1')).toBe(false)
    m.shutdown()
  })

  it('completar duas vezes ao mesmo tempo grava um arquivo só', async () => {
    let written = 0
    const m = manager({
      assembleFile: async () => {
        written++
        await new Promise((r) => setTimeout(r, 5))
        return '/x'
      },
    })
    await m.startUpload(file('u'))
    await m.receiveChunk({ type: 'FILE_UPLOAD_CHUNK', uploadId: 'u', chunkIndex: 0, data: btoa('teste') })
    const complete = () => m.completeUpload({ type: 'FILE_UPLOAD_COMPLETE', uploadId: 'u' })
    const results = await Promise.all([complete(), complete()])
    expect(results.filter((r) => r.success)).toHaveLength(1)
    expect(written).toBe(1)
    m.shutdown()
  })

  it('publicPath define a URL devolvida', async () => {
    const { mkdtemp, rm } = await import('fs/promises')
    const { tmpdir } = await import('os')
    const { join } = await import('path')
    const uploadsDir = await mkdtemp(join(tmpdir(), 'live-upload-'))
    const url = async (config: FileUploadConfig) => {
      const m = manager({ uploadsDir, ...config })
      await m.startUpload(file('u'))
      await m.receiveChunk({ type: 'FILE_UPLOAD_CHUNK', uploadId: 'u', chunkIndex: 0, data: btoa('teste') })
      const { fileUrl } = await m.completeUpload({ type: 'FILE_UPLOAD_COMPLETE', uploadId: 'u' })
      m.shutdown()
      return fileUrl
    }
    expect(await url({})).toMatch(/^\/uploads\/[\w-]+\.txt$/)
    expect(await url({ publicPath: '/api/uploads/' })).toMatch(/^\/api\/uploads\/[\w-]+\.txt$/)
    await rm(uploadsDir, { recursive: true })
  })
})
