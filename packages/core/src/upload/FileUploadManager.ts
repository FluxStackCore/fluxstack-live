// @fluxstack/live - File Upload Manager
//
// Handles chunked file uploads over WebSocket with security validations.

import { liveLog } from '../debug/LiveLogger'
import { MIN_UPLOAD_CHUNK_SIZE, MAX_UPLOAD_CHUNK_SIZE } from '../protocol/constants'
import type {
  ActiveUpload,
  FileUploadStartMessage,
  FileUploadChunkMessage,
  FileUploadCompleteMessage,
  FileUploadProgressResponse,
  FileUploadCompleteResponse,
  UntrustedFields,
} from '../protocol/messages'
import { errorMessage } from '../utils/errors'
import { errorCode, LiveError, type AnyLiveErrorCode } from '../protocol/errors'
import type { LiveComponentUpload } from '../component/LiveComponent'

// Magic bytes mapping for content validation
const MAGIC_BYTES: Record<string, { bytes: number[]; offset?: number }[]> = {
  'image/jpeg': [{ bytes: [0xff, 0xd8, 0xff] }],
  'image/png': [{ bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }],
  'image/gif': [{ bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] }, { bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] }],
  'image/webp': [{ bytes: [0x52, 0x49, 0x46, 0x46], offset: 0 }],
  'application/pdf': [{ bytes: [0x25, 0x50, 0x44, 0x46] }],
  'application/zip': [{ bytes: [0x50, 0x4b, 0x03, 0x04] }, { bytes: [0x50, 0x4b, 0x05, 0x06] }],
  'application/gzip': [{ bytes: [0x1f, 0x8b] }],
}

/**
 * Extensões que o navegador abre como página, e os tipos que podem usá-las. Quem serve a pasta decide pelo
 * nome do arquivo: um `foto.html` enviado como `image/png` rodaria script no endereço da aplicação.
 */
const HTML = ['text/html', 'application/xhtml+xml']
const XML = ['application/xml', 'text/xml']
const PAGE_EXTENSIONS: Record<string, string[]> = {
  '.html': HTML,
  '.htm': HTML,
  '.shtml': HTML,
  '.xhtml': HTML,
  '.xht': HTML,
  '.svg': ['image/svg+xml'],
  '.svgz': ['image/svg+xml'],
  '.xml': XML,
  '.xsl': [...XML, 'application/xslt+xml'],
  '.xslt': [...XML, 'application/xslt+xml'],
}

export interface FileUploadConfig {
  maxUploadSize?: number
  /** Tempo sem receber nada (ms) depois do qual o upload cede a vaga a outro. Default: 30000. */
  chunkTimeout?: number
  /** Bytes por usuário logado (ou por conexão anônima) a cada `quotaResetInterval`. Default: 500MB. */
  maxBytesPerUser?: number
  /** O mesmo por endereço IP, para anônimos: reconectar não a zera. Default: 500MB. */
  maxBytesPerIp?: number
  /** Uploads em andamento no servidor inteiro. Default: 1000. */
  maxActiveUploads?: number
  /** Uploads em andamento por usuário logado ou, se anônimo, por IP. Default: 100. */
  maxActiveUploadsPerClient?: number
  /** Soma dos uploads em andamento, que ficam na memória até terminar. Default: 1GB. */
  maxActiveBytes?: number
  quotaResetInterval?: number
  allowedTypes?: string[]
  blockedExtensions?: string[]
  uploadsDir?: string
  /**
   * Endereço público de `uploadsDir`: a URL devolvida é `${publicPath}/<arquivo>`.
   * Quem serve a pasta é a sua aplicação. Default: '/uploads'.
   */
  publicPath?: string
  /** Custom file assembly handler - if not provided, uses default fs assembly */
  assembleFile?: (upload: ActiveUpload) => Promise<string>
}

/** Limites deste upload, além dos do servidor. */
export interface UploadStartOptions extends LiveComponentUpload {
  /** Endereço IP da conexão. */
  remoteAddress?: string | undefined
}

/** Um cliente IPv6 recebe um /64 inteiro: trocar de endereço dentro dele não dá cota nova. */
function addressKey(address: string): string {
  const v4 = address.match(/(?:^|:)(\d+(?:\.\d+){3})$/)
  if (v4) return `ip:${v4[1]}`
  const [head = '', tail] = address.toLowerCase().split('::')
  const groups = head.split(':').filter(Boolean)
  if (tail !== undefined) {
    const last = tail.split(':').filter(Boolean)
    while (groups.length + last.length < 8) groups.push('0')
    groups.push(...last)
  }
  return `ip:${groups.slice(0, 4).join(':')}`
}

const matchesType = (fileType: string, accepted: string) =>
  accepted.endsWith('/*') ? fileType.startsWith(accepted.slice(0, -1)) : fileType === accepted

export class FileUploadManager {
  private activeUploads = new Map<string, ActiveUpload>()
  private readonly maxUploadSize: number
  private readonly chunkTimeout: number
  private userUploadBytes = new Map<string, number>()
  private readonly maxBytesPerUser: number
  private readonly maxBytesPerIp: number
  private readonly maxActiveUploads: number
  private readonly maxActiveUploadsPerClient: number
  private readonly maxActiveBytes: number
  private readonly quotaResetInterval: number
  private readonly allowedTypes: string[]
  private readonly blockedExtensions: Set<string>
  private readonly uploadsDir: string
  private readonly publicPath: string
  private readonly customAssembleFile?: ((upload: ActiveUpload) => Promise<string>) | undefined

  private cleanupTimer?: ReturnType<typeof setInterval>
  private quotaTimer?: ReturnType<typeof setInterval>

  constructor(config: FileUploadConfig = {}) {
    this.maxUploadSize = config.maxUploadSize ?? 50 * 1024 * 1024
    this.chunkTimeout = config.chunkTimeout ?? 30000
    this.maxBytesPerUser = config.maxBytesPerUser ?? 500 * 1024 * 1024
    this.maxBytesPerIp = config.maxBytesPerIp ?? 500 * 1024 * 1024
    this.maxActiveUploads = config.maxActiveUploads ?? 1000
    this.maxActiveUploadsPerClient = config.maxActiveUploadsPerClient ?? 100
    this.maxActiveBytes = config.maxActiveBytes ?? 1024 * 1024 * 1024
    this.quotaResetInterval = config.quotaResetInterval ?? 24 * 60 * 60 * 1000
    this.allowedTypes = config.allowedTypes ?? [
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
      'image/svg+xml',
      'application/pdf',
      'text/plain',
      'text/csv',
      'text/markdown',
      'application/json',
      'application/zip',
      'application/gzip',
    ]
    this.blockedExtensions = new Set(
      config.blockedExtensions ?? [
        '.exe',
        '.bat',
        '.cmd',
        '.com',
        '.msi',
        '.scr',
        '.pif',
        '.sh',
        '.bash',
        '.zsh',
        '.csh',
        '.ps1',
        '.psm1',
        '.psd1',
        '.vbs',
        '.vbe',
        '.js',
        '.jse',
        '.wsf',
        '.wsh',
        '.dll',
        '.sys',
        '.drv',
        '.so',
        '.dylib',
      ],
    )
    this.uploadsDir = config.uploadsDir ?? './uploads'
    this.publicPath = (config.publicPath ?? '/uploads').replace(/\/+$/, '')
    this.customAssembleFile = config.assembleFile

    this.cleanupTimer = setInterval(() => this.dropStalledUploads(this.chunkTimeout * 2), 5 * 60 * 1000)
    this.quotaTimer = setInterval(() => this.resetUploadQuotas(), this.quotaResetInterval)
  }

  /**
   * @param userId       id AUTENTICADO do usuário (quota). Nunca o enviado pelo cliente.
   * @param connectionId conexão dona do upload; sem userId, a quota é por conexão e por IP.
   * @param options      endereço da conexão e limites do componente (`static upload`).
   */
  async startUpload(
    message: UntrustedFields<FileUploadStartMessage>,
    userId?: string,
    connectionId?: string,
    options: UploadStartOptions = {},
  ): Promise<{ success: boolean; error?: string; code?: AnyLiveErrorCode }> {
    try {
      // Campos vêm do cliente: cada um é validado antes do uso.
      const { uploadId, componentId, filename, fileType, fileSize, chunkSize = 64 * 1024 } = message
      const maxChunkSize = message.maxChunkSize ?? chunkSize

      if (typeof uploadId !== 'string' || uploadId.length === 0 || uploadId.length > 128) {
        throw new Error('Invalid uploadId')
      }
      if (componentId !== undefined && typeof componentId !== 'string') {
        throw new Error('Invalid componentId')
      }
      if (typeof filename !== 'string' || typeof fileType !== 'string') {
        throw new Error('Invalid filename or fileType')
      }
      if (typeof fileSize !== 'number' || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
        throw new Error(`Invalid fileSize: ${fileSize}`)
      }
      if (
        typeof chunkSize !== 'number' ||
        !Number.isSafeInteger(chunkSize) ||
        chunkSize < MIN_UPLOAD_CHUNK_SIZE ||
        chunkSize > MAX_UPLOAD_CHUNK_SIZE
      ) {
        throw new Error(`Invalid chunkSize: ${chunkSize} (allowed ${MIN_UPLOAD_CHUNK_SIZE}-${MAX_UPLOAD_CHUNK_SIZE})`)
      }
      if (
        typeof maxChunkSize !== 'number' ||
        !Number.isSafeInteger(maxChunkSize) ||
        maxChunkSize < chunkSize ||
        maxChunkSize > MAX_UPLOAD_CHUNK_SIZE
      ) {
        throw new Error(`Invalid maxChunkSize: ${maxChunkSize} (allowed ${chunkSize}-${MAX_UPLOAD_CHUNK_SIZE})`)
      }

      const maxSize = Math.min(this.maxUploadSize, options.maxSize ?? Infinity)
      if (fileSize > maxSize) {
        throw new LiveError('UPLOAD_DENIED', `File too large: ${fileSize} bytes. Max: ${maxSize} bytes`)
      }

      const typeAllowed =
        (this.allowedTypes.length === 0 || this.allowedTypes.includes(fileType)) &&
        (!options.types || options.types.some((accepted) => matchesType(fileType, accepted)))
      if (!typeAllowed) throw new LiveError('UPLOAD_DENIED', `File type not allowed: ${fileType}`)

      // Sanitize filename
      const pathModule = await import('path')
      const safeBase = pathModule.basename(filename)
      const ext = pathModule.extname(safeBase).toLowerCase()
      if (this.blockedExtensions.has(ext)) {
        throw new Error(`File extension not allowed: ${ext}`)
      }
      if (PAGE_EXTENSIONS[ext]?.includes(fileType) === false) {
        throw new LiveError('UPLOAD_DENIED', `File extension ${ext} does not match its type: ${fileType}`)
      }

      // Double extension prevention
      const parts = safeBase.split('.')
      if (parts.length > 2) {
        for (const part of parts.slice(1, -1)) {
          const intermediateExt = '.' + part.toLowerCase()
          if (this.blockedExtensions.has(intermediateExt)) {
            throw new Error(`Suspicious double extension detected: ${intermediateExt} in ${safeBase}`)
          }
        }
      }

      if (safeBase.length > 255) {
        throw new Error('Filename too long')
      }

      if (this.activeUploads.has(uploadId)) {
        throw new Error(`Upload ${uploadId} already in progress`)
      }

      // Daqui até registrar o upload não há await: dois pedidos juntos não passam pela mesma cota.
      const ipKey = options.remoteAddress === undefined ? undefined : addressKey(options.remoteAddress)
      const clientKey = userId ?? ipKey
      this.assertCapacity(fileSize, clientKey)
      this.consumeQuota(fileSize, userId, connectionId, ipKey)

      const totalChunks = Math.ceil(fileSize / chunkSize)
      const upload: ActiveUpload = {
        uploadId,
        // Sem componentId o upload fica "solto" (comportamento antigo: campo vazio).
        componentId: componentId ?? '',
        filename,
        fileType,
        fileSize,
        totalChunks,
        receivedChunks: new Map(),
        bytesReceived: 0,
        startTime: Date.now(),
        lastChunkTime: Date.now(),
        ...(connectionId !== undefined ? { ownerConnectionId: connectionId } : {}),
        clientKey,
        chunkSize,
        maxChunkSize,
      }

      this.activeUploads.set(uploadId, upload)

      liveLog('messages', componentId ?? null, `Upload started: ${uploadId} (${filename}, ${fileSize} bytes)`)

      return { success: true }
    } catch (error) {
      return { success: false, error: errorMessage(error), code: errorCode(error, 'INVALID_MESSAGE') }
    }
  }

  /** Um upload parado há mais que `chunkTimeout` perde a vaga quando ela faz falta. */
  private assertCapacity(fileSize: number, clientKey: string | undefined): void {
    const refusal = this.capacityRefusal(fileSize, clientKey)
    if (!refusal) return
    const stillRefused = this.dropStalledUploads(this.chunkTimeout)
      ? this.capacityRefusal(fileSize, clientKey)
      : refusal
    if (stillRefused) throw new LiveError('RATE_LIMITED', stillRefused)
  }

  private capacityRefusal(fileSize: number, clientKey: string | undefined): string | undefined {
    let bytes = fileSize
    let fromClient = 0
    for (const upload of this.activeUploads.values()) {
      bytes += upload.fileSize
      if (clientKey !== undefined && upload.clientKey === clientKey) fromClient++
    }
    if (fromClient >= this.maxActiveUploadsPerClient) {
      return 'Too many uploads in progress from this client'
    }
    if (this.activeUploads.size >= this.maxActiveUploads || bytes > this.maxActiveBytes) {
      return 'Too many uploads in progress on the server'
    }
    return undefined
  }

  /** Logado: cota do usuário. Anônimo: a da conexão e a do IP, que sobrevive à reconexão. */
  private consumeQuota(bytes: number, userId?: string, connectionId?: string, ipKey?: string): void {
    const quotas: [key: string, limit: number][] = []
    if (userId) quotas.push([userId, this.maxBytesPerUser])
    else {
      if (connectionId) quotas.push([`conn:${connectionId}`, this.maxBytesPerUser])
      if (ipKey) quotas.push([ipKey, this.maxBytesPerIp])
    }
    const used = (key: string) => this.userUploadBytes.get(key) ?? 0
    if (quotas.some(([key, limit]) => used(key) + bytes > limit)) {
      throw new LiveError('RATE_LIMITED', 'Upload quota exceeded for user.')
    }
    for (const [key] of quotas) this.userUploadBytes.set(key, used(key) + bytes)
  }

  async receiveChunk(
    message: UntrustedFields<FileUploadChunkMessage>,
    binaryData: Buffer | null = null,
    connectionId?: string,
  ): Promise<FileUploadProgressResponse | null> {
    const { uploadId, chunkIndex, data } = message

    const upload = this.getOwnedUpload(uploadId, connectionId)
    // totalChunks SEMPRE o calculado no start — o valor do cliente é ignorado.
    const totalChunks = upload.totalChunks

    if (
      typeof chunkIndex !== 'number' ||
      !Number.isInteger(chunkIndex) ||
      chunkIndex < 0 ||
      chunkIndex >= totalChunks
    ) {
      throw new Error(`Invalid chunk index: ${chunkIndex}`)
    }

    if (!upload.receivedChunks.has(chunkIndex)) {
      let chunk: string | Buffer
      let chunkBytes: number
      if (binaryData) {
        chunk = binaryData
        chunkBytes = binaryData.length
      } else {
        if (typeof data !== 'string') throw new Error('Invalid chunk data')
        chunk = data
        chunkBytes = Buffer.from(data, 'base64').length
      }
      const maxChunk = upload.maxChunkSize ?? upload.chunkSize ?? Infinity
      if (chunkBytes > maxChunk) {
        throw new Error(`Chunk too large: ${chunkBytes} > ${maxChunk}`)
      }
      if (upload.bytesReceived + chunkBytes > upload.fileSize) {
        throw new Error(`Upload exceeds declared fileSize (${upload.fileSize} bytes)`)
      }
      upload.receivedChunks.set(chunkIndex, chunk)
      upload.lastChunkTime = Date.now()
      upload.bytesReceived += chunkBytes
    }

    const progress = (upload.bytesReceived / upload.fileSize) * 100

    return {
      type: 'FILE_UPLOAD_PROGRESS',
      componentId: upload.componentId,
      uploadId: upload.uploadId,
      chunkIndex,
      totalChunks,
      bytesUploaded: Math.min(upload.bytesReceived, upload.fileSize),
      totalBytes: upload.fileSize,
      progress: Math.min(progress, 100),
      timestamp: Date.now(),
    }
  }

  async completeUpload(
    message: UntrustedFields<FileUploadCompleteMessage>,
    connectionId?: string,
  ): Promise<FileUploadCompleteResponse> {
    try {
      const { uploadId } = message

      const upload = this.getOwnedUpload(uploadId, connectionId)

      if (upload.bytesReceived !== upload.fileSize) {
        throw new Error(`Incomplete upload: received ${upload.bytesReceived}/${upload.fileSize} bytes`)
      }

      this.validateContentMagicBytes(upload)

      // Antes do await: um segundo pedido não grava outra cópia do mesmo arquivo.
      this.activeUploads.delete(upload.uploadId)
      const fileUrl = this.customAssembleFile
        ? await this.customAssembleFile(upload)
        : await this.defaultAssembleFile(upload)

      return {
        type: 'FILE_UPLOAD_COMPLETE',
        componentId: upload.componentId,
        uploadId: upload.uploadId,
        success: true,
        filename: upload.filename,
        fileUrl,
        timestamp: Date.now(),
      }
    } catch (error) {
      return {
        type: 'FILE_UPLOAD_COMPLETE',
        componentId: '',
        uploadId: typeof message.uploadId === 'string' ? message.uploadId : '',
        success: false,
        error: errorMessage(error),
        timestamp: Date.now(),
      }
    }
  }

  /**
   * Busca um upload garantindo que pertence à conexão. Mesma mensagem de
   * "não encontrado" para não revelar uploadIds de terceiros.
   */
  private getOwnedUpload(uploadId: unknown, connectionId?: string): ActiveUpload {
    const upload = typeof uploadId === 'string' ? this.activeUploads.get(uploadId) : undefined
    if (!upload) throw new Error(`Upload ${uploadId} not found`)
    if (upload.ownerConnectionId && upload.ownerConnectionId !== connectionId) {
      throw new Error(`Upload ${uploadId} not found`)
    }
    return upload
  }

  /** Cancela os uploads iniciados por uma conexão: todos (no close) ou os de um componente. */
  cancelConnectionUploads(connectionId: string, componentId?: string): number {
    let cancelled = 0
    if (componentId === undefined) this.userUploadBytes.delete(`conn:${connectionId}`)
    for (const [uploadId, upload] of this.activeUploads) {
      if (componentId !== undefined && upload.componentId !== componentId) continue
      if (upload.ownerConnectionId === connectionId) {
        this.activeUploads.delete(uploadId)
        cancelled++
      }
    }
    return cancelled
  }

  private async defaultAssembleFile(upload: ActiveUpload): Promise<string> {
    const { writeFile, mkdir } = await import('fs/promises')
    const { existsSync } = await import('fs')
    const { join, extname, basename } = await import('path')

    if (!existsSync(this.uploadsDir)) {
      await mkdir(this.uploadsDir, { recursive: true })
    }

    const extension = extname(basename(upload.filename)).toLowerCase()
    const safeFilename = `${crypto.randomUUID()}${extension}`
    const filePath = join(this.uploadsDir, safeFilename)

    const chunks: Buffer[] = []
    for (let i = 0; i < upload.totalChunks; i++) {
      const chunkData = upload.receivedChunks.get(i)
      if (chunkData) {
        if (Buffer.isBuffer(chunkData)) {
          chunks.push(chunkData)
        } else {
          chunks.push(Buffer.from(chunkData, 'base64'))
        }
      }
    }

    await writeFile(filePath, Buffer.concat(chunks))
    return `${this.publicPath}/${safeFilename}`
  }

  private validateContentMagicBytes(upload: ActiveUpload): void {
    const expectedSignatures = MAGIC_BYTES[upload.fileType]
    if (!expectedSignatures) return

    const firstChunk = upload.receivedChunks.get(0)
    if (!firstChunk) throw new Error('Cannot validate file content: first chunk missing')

    const headerBuffer = Buffer.isBuffer(firstChunk) ? firstChunk : Buffer.from(firstChunk, 'base64')

    let matched = false
    for (const sig of expectedSignatures) {
      const offset = sig.offset ?? 0
      if (headerBuffer.length < offset + sig.bytes.length) continue

      let sigMatches = true
      for (let i = 0; i < sig.bytes.length; i++) {
        if (headerBuffer[offset + i] !== sig.bytes[i]) {
          sigMatches = false
          break
        }
      }

      if (sigMatches) {
        matched = true
        break
      }
    }

    if (!matched) {
      throw new Error(
        `File content does not match claimed type '${upload.fileType}'. ` +
          `The file may be disguised as a different format.`,
      )
    }
  }

  /** Devolve quantos saíram. */
  private dropStalledUploads(maxSilence: number): number {
    const now = Date.now()
    let dropped = 0
    for (const [uploadId, upload] of this.activeUploads) {
      if (now - upload.lastChunkTime > maxSilence) {
        this.activeUploads.delete(uploadId)
        dropped++
        liveLog('messages', null, `Cleaned up stale upload: ${uploadId}`)
      }
    }
    return dropped
  }

  private resetUploadQuotas(): void {
    this.userUploadBytes.clear()
  }

  getUserUploadUsage(userId: string): { used: number; limit: number; remaining: number } {
    const used = this.userUploadBytes.get(userId) || 0
    return { used, limit: this.maxBytesPerUser, remaining: Math.max(0, this.maxBytesPerUser - used) }
  }

  getUploadStatus(uploadId: string): ActiveUpload | null {
    return this.activeUploads.get(uploadId) || null
  }

  /** Cancel an active upload. Called when client disconnects. */
  cancelUpload(uploadId: string): boolean {
    return this.activeUploads.delete(uploadId)
  }

  /** Cancel all uploads for a given componentId. Called on connection close. */
  cancelComponentUploads(componentId: string): number {
    let cancelled = 0
    for (const [uploadId, upload] of this.activeUploads) {
      if (upload.componentId === componentId) {
        this.activeUploads.delete(uploadId)
        cancelled++
      }
    }
    return cancelled
  }

  getStats() {
    return {
      activeUploads: this.activeUploads.size,
      maxUploadSize: this.maxUploadSize,
      allowedTypes: this.allowedTypes,
    }
  }

  shutdown(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
    if (this.quotaTimer) clearInterval(this.quotaTimer)
  }
}
