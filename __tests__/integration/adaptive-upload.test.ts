// Upload com pedaços que crescem, contra o FileUploadManager real.
import { describe, it, expect, afterEach } from 'vitest'
import { FileUploadManager } from '../../packages/core/src/upload/FileUploadManager'
import type { ActiveUpload } from '../../packages/core/src/protocol/messages'
import { ChunkedUploader, type ChunkedUploadOptions } from '../../packages/client/src/upload'
import { decodeBinaryChunk } from '../../packages/core/src/protocol/binary'

let manager: FileUploadManager
afterEach(() => manager.shutdown())

async function upload(size: number, options: Partial<ChunkedUploadOptions>) {
  const chunkSizes: number[] = []
  let assembled: Buffer | undefined
  manager = new FileUploadManager({
    allowedTypes: [],
    assembleFile: async (upload: ActiveUpload) => {
      assembled = Buffer.concat([...upload.receivedChunks.values()].map((c) => c as Buffer))
      return '/ok'
    },
  })
  const bytes = Uint8Array.from({ length: size }, (_, i) => i % 251)
  const errors: string[] = []
  const uploader = new ChunkedUploader('c', {
    adaptiveChunking: true,
    ...options,
    onError: (e) => errors.push(e),
    sendMessageAndWait: async (message: any) =>
      message.type === 'FILE_UPLOAD_START'
        ? ((await manager.startUpload(message)) as any)
        : ((await manager.completeUpload(message)) as any),
    sendBinaryAndWait: async (frame) => {
      const { header, data } = decodeBinaryChunk(frame)
      chunkSizes.push(data.length)
      return (await manager.receiveChunk({ ...header, data: '' }, data)) as any
    },
  })
  await uploader.uploadFile(new File([bytes], 'f.bin'))
  return { errors, chunkSizes, intact: assembled?.equals(Buffer.from(bytes)) }
}

describe('adaptiveChunking', () => {
  it('os pedaços crescem além do inicial e o servidor aceita', async () => {
    const r = await upload(2_000_000, { chunkSize: 16 * 1024 })
    expect(r.errors).toEqual([])
    expect(Math.max(...r.chunkSizes)).toBeGreaterThan(16 * 1024)
    expect(r.intact).toBe(true)
  })

  it('pedaço inicial menor que chunkSize', async () => {
    const r = await upload(200_000, { adaptiveConfig: { initialChunkSize: 4 * 1024, minChunkSize: 4 * 1024 } })
    expect(r.errors).toEqual([])
    expect(r.intact).toBe(true)
  })

  it('maxChunkSize acima do teto do servidor é limitado a ele', async () => {
    const r = await upload(8_000_000, { chunkSize: 512 * 1024, adaptiveConfig: { maxChunkSize: 8 * 1024 * 1024 } })
    expect(r.errors).toEqual([])
    expect(Math.max(...r.chunkSizes)).toBe(1024 * 1024)
  })
})
