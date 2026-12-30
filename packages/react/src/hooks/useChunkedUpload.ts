// @fluxstack/live-react - useChunkedUpload Hook
//
// React hook wrapping ChunkedUploader from @fluxstack/live-client.

import { useState, useCallback, useRef } from 'react'
import { ChunkedUploader } from '@fluxstack/live-client'
import type { ChunkedUploadOptions, ChunkedUploadState } from '@fluxstack/live-client'

export type { ChunkedUploadOptions, ChunkedUploadState }

export function useChunkedUpload(componentId: string, options: ChunkedUploadOptions) {
  const [state, setState] = useState<ChunkedUploadState>({
    uploading: false,
    progress: 0,
    error: null,
    uploadId: null,
    bytesUploaded: 0,
    totalBytes: 0,
  })

  const uploaderRef = useRef<ChunkedUploader | null>(null)
  // O uploader vive mais que um render: lê daqui as funções e o id atuais.
  const optionsRef = useRef(options)
  optionsRef.current = options
  const componentIdRef = useRef(componentId)
  componentIdRef.current = componentId

  if (!uploaderRef.current) {
    uploaderRef.current = new ChunkedUploader(componentId, {
      ...options,
      onProgress: (progress, bytesUploaded, totalBytes) => {
        setState((prev) => ({ ...prev, progress, bytesUploaded }))
        optionsRef.current.onProgress?.(progress, bytesUploaded, totalBytes)
      },
      onComplete: (response) => {
        setState((prev) => ({ ...prev, uploading: false, progress: 100, bytesUploaded: prev.totalBytes }))
        optionsRef.current.onComplete?.(response)
      },
      onError: (error) => {
        setState((prev) => ({ ...prev, uploading: false, error }))
        optionsRef.current.onError?.(error)
      },
    })
  }

  const uploadFile = useCallback(async (file: File) => {
    setState({ uploading: true, progress: 0, error: null, uploadId: null, bytesUploaded: 0, totalBytes: file.size })
    uploaderRef.current!.setComponentId(componentIdRef.current)
    await uploaderRef.current!.uploadFile(file)
  }, [])

  const cancelUpload = useCallback(() => {
    uploaderRef.current?.cancelUpload()
    setState((prev) => ({ ...prev, uploading: false, error: 'Upload cancelled' }))
  }, [])

  const reset = useCallback(() => {
    uploaderRef.current?.reset()
    setState({ uploading: false, progress: 0, error: null, uploadId: null, bytesUploaded: 0, totalBytes: 0 })
  }, [])

  return { ...state, uploadFile, cancelUpload, reset }
}
