// @fluxstack/live-client - Chunked Upload Manager
//
// Framework-agnostic chunked file upload with adaptive sizing and binary protocol.

import type {
  FileUploadStartMessage,
  FileUploadChunkMessage,
  FileUploadCompleteMessage,
  FileUploadCompleteResponse,
  BinaryChunkHeader,
  WebSocketResponse,
} from '@fluxstack/live'
import { generateId } from './generateId'
import type { LiveOutgoingMessage } from './protocol'

/** Progresso de um chunk (`FILE_UPLOAD_PROGRESS`), se a resposta tiver essa forma. */
function readUploadProgress(
  response: WebSocketResponse | undefined,
): { progress: number; bytesUploaded: number } | null {
  if (!response || typeof response.progress !== 'number' || typeof response.bytesUploaded !== 'number') return null
  return { progress: response.progress, bytesUploaded: response.bytesUploaded }
}

/** Normaliza a resposta de `FILE_UPLOAD_COMPLETE` para o tipo público. */
function toCompleteResponse(
  response: WebSocketResponse,
  componentId: string,
  uploadId: string,
): FileUploadCompleteResponse {
  return {
    type: 'FILE_UPLOAD_COMPLETE',
    componentId: response.componentId ?? componentId,
    uploadId: response.uploadId ?? uploadId,
    success: response.success === true,
    filename: response.filename,
    fileUrl: response.fileUrl,
    error: response.error,
    requestId: response.requestId,
    timestamp: response.timestamp ?? Date.now(),
  }
}

// ===== Adaptive Chunk Sizer =====

export interface AdaptiveChunkConfig {
  minChunkSize: number
  maxChunkSize: number
  initialChunkSize: number
  targetLatency: number
  adjustmentFactor: number
  measurementWindow: number
}

export interface ChunkMetrics {
  chunkIndex: number
  chunkSize: number
  startTime: number
  endTime: number
  latency: number
  throughput: number
  success: boolean
}

export class AdaptiveChunkSizer {
  private config: Required<AdaptiveChunkConfig>
  private currentChunkSize: number
  private metrics: ChunkMetrics[] = []
  private consecutiveErrors = 0
  private consecutiveSuccesses = 0

  constructor(config: Partial<AdaptiveChunkConfig> = {}) {
    this.config = {
      minChunkSize: config.minChunkSize ?? 16 * 1024,
      maxChunkSize: config.maxChunkSize ?? 1024 * 1024,
      initialChunkSize: config.initialChunkSize ?? 64 * 1024,
      targetLatency: config.targetLatency ?? 200,
      adjustmentFactor: config.adjustmentFactor ?? 1.5,
      measurementWindow: config.measurementWindow ?? 3,
    }
    this.currentChunkSize = this.config.initialChunkSize
  }

  getChunkSize(): number {
    return this.currentChunkSize
  }

  recordChunkStart(_chunkIndex: number): number {
    return Date.now()
  }

  recordChunkComplete(chunkIndex: number, chunkSize: number, startTime: number, success: boolean): void {
    const endTime = Date.now()
    const latency = endTime - startTime
    const throughput = success ? (chunkSize / latency) * 1000 : 0

    this.metrics.push({ chunkIndex, chunkSize, startTime, endTime, latency, throughput, success })

    if (this.metrics.length > this.config.measurementWindow * 2) {
      this.metrics = this.metrics.slice(-this.config.measurementWindow * 2)
    }

    if (success) {
      this.consecutiveSuccesses++
      this.consecutiveErrors = 0
      this.adjustUp(latency)
    } else {
      this.consecutiveErrors++
      this.consecutiveSuccesses = 0
      this.adjustDown()
    }
  }

  private adjustUp(latency: number): void {
    if (this.consecutiveSuccesses < 2) return
    if (latency > this.config.targetLatency) return

    const latencyRatio = this.config.targetLatency / latency
    let newSize = Math.floor(this.currentChunkSize * Math.min(latencyRatio, this.config.adjustmentFactor))
    newSize = Math.min(newSize, this.config.maxChunkSize)
    if (newSize > this.currentChunkSize) this.currentChunkSize = newSize
  }

  private adjustDown(): void {
    const decreaseFactor = this.consecutiveErrors > 1 ? 2 : this.config.adjustmentFactor
    let newSize = Math.floor(this.currentChunkSize / decreaseFactor)
    newSize = Math.max(newSize, this.config.minChunkSize)
    if (newSize < this.currentChunkSize) this.currentChunkSize = newSize
  }

  getAverageThroughput(): number {
    const recent = this.metrics.slice(-this.config.measurementWindow).filter((m) => m.success)
    if (recent.length === 0) return 0
    return recent.reduce((sum, m) => sum + m.throughput, 0) / recent.length
  }

  getStats() {
    return {
      currentChunkSize: this.currentChunkSize,
      averageThroughput: this.getAverageThroughput(),
      consecutiveSuccesses: this.consecutiveSuccesses,
      consecutiveErrors: this.consecutiveErrors,
      totalMeasurements: this.metrics.length,
    }
  }

  reset(): void {
    this.currentChunkSize = this.config.initialChunkSize
    this.metrics = []
    this.consecutiveErrors = 0
    this.consecutiveSuccesses = 0
  }
}

// ===== Binary Protocol =====

/**
 * Creates a binary message with header + data
 * Format: [4 bytes header length LE][JSON header][binary data]
 */
export function createBinaryChunkMessage(header: BinaryChunkHeader, chunkData: Uint8Array): ArrayBuffer {
  const headerJson = JSON.stringify(header)
  const headerBytes = new TextEncoder().encode(headerJson)

  const totalSize = 4 + headerBytes.length + chunkData.length
  const buffer = new ArrayBuffer(totalSize)
  const view = new DataView(buffer)
  const uint8View = new Uint8Array(buffer)

  view.setUint32(0, headerBytes.length, true)
  uint8View.set(headerBytes, 4)
  uint8View.set(chunkData, 4 + headerBytes.length)

  return buffer
}

// ===== Chunked Uploader =====

/** Maior pedaço que o servidor aceita (`MAX_UPLOAD_CHUNK_SIZE` no core). */
const MAX_CHUNK_SIZE = 1024 * 1024

export interface ChunkedUploadOptions {
  chunkSize?: number
  maxFileSize?: number
  allowedTypes?: string[]
  sendMessageAndWait: (message: LiveOutgoingMessage, timeout?: number) => Promise<WebSocketResponse>
  sendBinaryAndWait?: (data: ArrayBuffer, requestId: string, timeout?: number) => Promise<WebSocketResponse>
  onProgress?: (progress: number, bytesUploaded: number, totalBytes: number) => void
  onComplete?: (response: FileUploadCompleteResponse) => void
  onError?: (error: string) => void
  adaptiveChunking?: boolean
  adaptiveConfig?: Partial<AdaptiveChunkConfig>
  useBinaryProtocol?: boolean
}

export interface ChunkedUploadState {
  uploading: boolean
  progress: number
  error: string | null
  uploadId: string | null
  bytesUploaded: number
  totalBytes: number
}

/**
 * Framework-agnostic chunked file uploader.
 * Manages the upload lifecycle without any UI framework dependency.
 */
export class ChunkedUploader {
  private options: Required<
    Pick<ChunkedUploadOptions, 'chunkSize' | 'maxFileSize' | 'allowedTypes' | 'useBinaryProtocol' | 'adaptiveChunking'>
  > &
    ChunkedUploadOptions
  /** Um por envio em andamento: cancelar vale para todos os que já começaram, e só para eles. */
  private readonly active = new Set<AbortController>()
  private adaptiveSizer: AdaptiveChunkSizer | null = null
  private _state: ChunkedUploadState = {
    uploading: false,
    progress: 0,
    error: null,
    uploadId: null,
    bytesUploaded: 0,
    totalBytes: 0,
  }
  private stateListeners = new Set<(state: ChunkedUploadState) => void>()

  constructor(
    private componentId: string,
    options: ChunkedUploadOptions,
  ) {
    this.options = {
      chunkSize: options.chunkSize ?? 64 * 1024,
      maxFileSize: options.maxFileSize ?? 50 * 1024 * 1024,
      allowedTypes: options.allowedTypes ?? [],
      useBinaryProtocol: options.useBinaryProtocol ?? true,
      adaptiveChunking: options.adaptiveChunking ?? false,
      ...options,
    }

    if (this.options.adaptiveChunking) {
      this.adaptiveSizer = new AdaptiveChunkSizer({
        initialChunkSize: this.options.chunkSize,
        minChunkSize: this.options.chunkSize,
        ...options.adaptiveConfig,
        maxChunkSize: this.maxAdaptiveChunk,
      })
    }
  }

  /** O componente ganha outro id a cada montagem; vale a partir do próximo `uploadFile`. */
  setComponentId(componentId: string): void {
    this.componentId = componentId
  }

  private get maxAdaptiveChunk(): number {
    return Math.min(this.options.adaptiveConfig?.maxChunkSize ?? MAX_CHUNK_SIZE, MAX_CHUNK_SIZE)
  }

  get state(): ChunkedUploadState {
    return { ...this._state }
  }

  onStateChange(callback: (state: ChunkedUploadState) => void): () => void {
    this.stateListeners.add(callback)
    return () => {
      this.stateListeners.delete(callback)
    }
  }

  private setState(patch: Partial<ChunkedUploadState>) {
    this._state = { ...this._state, ...patch }
    for (const cb of this.stateListeners) cb(this._state)
  }

  async uploadFile(file: File): Promise<void> {
    const { allowedTypes, maxFileSize, chunkSize, sendMessageAndWait, sendBinaryAndWait, useBinaryProtocol } =
      this.options
    const canUseBinary = useBinaryProtocol && sendBinaryAndWait

    // Validate
    if (allowedTypes.length > 0 && !allowedTypes.includes(file.type)) {
      const error = `Invalid file type: ${file.type}. Allowed: ${allowedTypes.join(', ')}`
      this.setState({ error })
      this.options.onError?.(error)
      return
    }

    if (file.size > maxFileSize) {
      const error = `File too large: ${file.size} bytes. Max: ${maxFileSize} bytes`
      this.setState({ error })
      this.options.onError?.(error)
      return
    }

    const controller = new AbortController()
    const { signal } = controller
    this.active.add(controller)
    try {
      const uploadId = generateId()
      this.adaptiveSizer?.reset()

      this.setState({ uploading: true, progress: 0, error: null, uploadId, bytesUploaded: 0, totalBytes: file.size })

      const initialChunkSize = this.adaptiveSizer?.getChunkSize() ?? chunkSize

      // Start upload
      const startMessage: FileUploadStartMessage = {
        type: 'FILE_UPLOAD_START',
        componentId: this.componentId,
        uploadId,
        filename: file.name,
        fileType: file.type,
        fileSize: file.size,
        // O servidor conta os pedaços pelo menor tamanho e recusa os acima do maior.
        chunkSize: initialChunkSize,
        ...(this.adaptiveSizer ? { maxChunkSize: Math.max(initialChunkSize, this.maxAdaptiveChunk) } : {}),
        requestId: `start-${uploadId}`,
      }

      const startResponse = await sendMessageAndWait(startMessage, 10000)
      if (signal.aborted) return
      if (!startResponse?.success) throw new Error(startResponse?.error || 'Failed to start upload')

      let offset = 0
      let chunkIndex = 0
      const estimatedTotalChunks = Math.ceil(file.size / initialChunkSize)

      while (offset < file.size) {
        const currentChunkSize = this.adaptiveSizer?.getChunkSize() ?? chunkSize
        const chunkEnd = Math.min(offset + currentChunkSize, file.size)
        const sliceBuffer = await file.slice(offset, chunkEnd).arrayBuffer()
        if (signal.aborted) return
        const chunkBytes = new Uint8Array(sliceBuffer)
        const chunkStartTime = this.adaptiveSizer?.recordChunkStart(chunkIndex) ?? 0
        const requestId = `chunk-${uploadId}-${chunkIndex}`

        try {
          let progressResponse: WebSocketResponse | undefined

          if (canUseBinary) {
            const header: BinaryChunkHeader = {
              type: 'FILE_UPLOAD_CHUNK',
              componentId: this.componentId,
              uploadId,
              chunkIndex,
              totalChunks: estimatedTotalChunks,
              requestId,
            }
            const binaryMessage = createBinaryChunkMessage(header, chunkBytes)
            progressResponse = await sendBinaryAndWait(binaryMessage, requestId, 10000)
          } else {
            let binary = ''
            for (const byte of chunkBytes) binary += String.fromCharCode(byte)

            const chunkMessage: FileUploadChunkMessage = {
              type: 'FILE_UPLOAD_CHUNK',
              componentId: this.componentId,
              uploadId,
              chunkIndex,
              totalChunks: estimatedTotalChunks,
              data: btoa(binary),
              requestId,
            }
            progressResponse = await sendMessageAndWait(chunkMessage, 10000)
          }

          if (signal.aborted) return
          const progress = readUploadProgress(progressResponse)
          if (progress) {
            this.setState({ progress: progress.progress, bytesUploaded: progress.bytesUploaded })
            this.options.onProgress?.(progress.progress, progress.bytesUploaded, file.size)
          }

          this.adaptiveSizer?.recordChunkComplete(chunkIndex, chunkBytes.length, chunkStartTime, true)
        } catch (error) {
          this.adaptiveSizer?.recordChunkComplete(chunkIndex, chunkBytes.length, chunkStartTime, false)
          throw error
        }

        offset += chunkBytes.length
        chunkIndex++

        if (!this.options.adaptiveChunking) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        if (signal.aborted) return
      }

      // Daqui em diante o servidor já grava o arquivo: não dá mais para cancelar.
      this.active.delete(controller)

      // Complete
      const completeMessage: FileUploadCompleteMessage = {
        type: 'FILE_UPLOAD_COMPLETE',
        componentId: this.componentId,
        uploadId,
        requestId: `complete-${uploadId}`,
      }

      const completeResponse = await sendMessageAndWait(completeMessage, 10000)

      if (completeResponse?.success) {
        this.setState({ uploading: false, progress: 100, bytesUploaded: file.size })
        this.options.onComplete?.(toCompleteResponse(completeResponse, this.componentId, uploadId))
      } else {
        throw new Error(completeResponse?.error || 'Upload completion failed')
      }
    } catch (error) {
      if (signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      this.setState({ uploading: false, error: message })
      this.options.onError?.(message)
    } finally {
      this.active.delete(controller)
    }
  }

  /**
   * Para os envios em andamento e avisa `onError('Upload cancelled')`. Não faz nada se não houver
   * nenhum, ou se o arquivo já foi todo enviado e o servidor está gravando.
   */
  cancelUpload(): void {
    if (this.active.size === 0) return
    for (const controller of this.active) controller.abort()
    this.active.clear()
    this.setState({ uploading: false, error: 'Upload cancelled' })
    this.options.onError?.('Upload cancelled')
  }

  reset(): void {
    this._state = { uploading: false, progress: 0, error: null, uploadId: null, bytesUploaded: 0, totalBytes: 0 }
    for (const cb of this.stateListeners) cb(this._state)
  }
}
