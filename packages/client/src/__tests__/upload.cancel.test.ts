import { beforeEach, describe, expect, it } from 'vitest'
import { ChunkedUploader } from '../upload'
import type { LiveOutgoingMessage } from '../protocol'

/** Servidor de upload: guarda os arquivos completos. */
const saved: unknown[] = []
const names = new Map<unknown, unknown>()
const errors: string[] = []
const completed: unknown[] = []
let onMessage: (type: string) => void

async function answer(message: LiveOutgoingMessage) {
  const { type, uploadId, filename } = message as { type: string; uploadId?: string; filename?: string }
  if (filename) names.set(uploadId, filename)
  onMessage(type)
  await new Promise((r) => setTimeout(r, 5))
  if (type === 'FILE_UPLOAD_COMPLETE') saved.push(names.get(uploadId))
  return { type, success: true, progress: 50, bytesUploaded: 1 } as never
}
const uploader = () =>
  new ChunkedUploader('c', {
    sendMessageAndWait: answer,
    chunkSize: 1000,
    onError: (e) => errors.push(e),
    onComplete: (r) => completed.push(r.success),
  })
const file = (name: string, size = 500) => new File([new Uint8Array(size)], name)

beforeEach(() => {
  for (const list of [saved, errors, completed]) list.length = 0
  onMessage = () => {}
})

describe('cancelar um envio', () => {
  it.each(['FILE_UPLOAD_START', 'FILE_UPLOAD_CHUNK'])('durante %s: nada é gravado', async (moment) => {
    const up = uploader()
    onMessage = (type) => type === moment && up.cancelUpload()
    await up.uploadFile(file('um-pedaco.txt'))
    expect({ saved, errors, completed }).toEqual({ saved: [], errors: ['Upload cancelled'], completed: [] })
    expect(up.state).toMatchObject({ uploading: false, error: 'Upload cancelled' })
  })

  it('o arquivo seguinte não ressuscita o cancelado, nem é afetado por ele', async () => {
    const up = uploader()
    const first = up.uploadFile(file('A', 5000))
    await new Promise((r) => setTimeout(r, 12))
    up.cancelUpload()
    await Promise.all([first, up.uploadFile(file('B', 3000))])
    expect({ saved, errors, completed }).toEqual({ saved: ['B'], errors: ['Upload cancelled'], completed: [true] })
    expect(up.state).toMatchObject({ uploading: false, error: null, progress: 100 })
  })

  it('tarde demais (o servidor já grava) ou sem envio: não muda nada', async () => {
    const up = uploader()
    onMessage = (type) => type === 'FILE_UPLOAD_COMPLETE' && up.cancelUpload()
    await up.uploadFile(file('A'))
    up.cancelUpload()
    expect({ saved, errors, completed }).toEqual({ saved: ['A'], errors: [], completed: [true] })
    expect(up.state.error).toBeNull()
  })
})
