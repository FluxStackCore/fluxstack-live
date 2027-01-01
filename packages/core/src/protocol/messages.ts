// @fluxstack/live - Protocol Message Types
//
// FROZEN: These message types define the wire protocol between client and server.
// Do NOT change existing types — only add new ones.

import type { AnyLiveErrorCode } from './errors'
import type { SignedState } from '../security/StateSignature'
import type { LiveAuthCredentials } from '../auth/types'
import type { GenericWebSocket } from '../transport/types'
import type { LiveComponent } from '../component/LiveComponent'

// ===== Client → Server Messages =====

/** Todos os valores de `type` que trafegam no envelope `LiveMessage`. */
export type LiveMessageType =
  | 'COMPONENT_MOUNT'
  | 'COMPONENT_UNMOUNT'
  | 'COMPONENT_SYNC'
  | 'SIGNATURE_PATCHES'
  | 'COMPONENT_REHYDRATE'
  | 'COMPONENT_ACTION'
  | 'CALL_ACTION'
  | 'ACTION_RESPONSE'
  | 'PROPERTY_UPDATE'
  | 'STATE_UPDATE'
  | 'STATE_DELTA'
  | 'STATE_REHYDRATED'
  // Renovação throttled do signedState (payload: `SignatureRenewal`)
  | 'STATE_SIGNATURE'
  | 'ERROR'
  | 'BROADCAST'
  | 'FILE_UPLOAD_START'
  | 'FILE_UPLOAD_CHUNK'
  | 'FILE_UPLOAD_COMPLETE'
  | 'COMPONENT_PING'
  | 'COMPONENT_PONG'
  // Auth system message
  | 'AUTH'
  // Room system messages
  | 'ROOM_JOIN'
  | 'ROOM_LEAVE'
  | 'ROOM_EMIT'
  | 'ROOM_STATE_SET'
  | 'ROOM_STATE_GET'

/**
 * Envelope genérico de mensagem (usado nos dois sentidos: o servidor também
 * emite `STATE_DELTA`/`STATE_UPDATE`/`ERROR` com este formato).
 *
 * `payload` é `unknown`: quem lê deve estreitar o tipo. Para mensagens vindas
 * do cliente, use `ClientMessage` (já validada por `parseClientMessage`).
 */
export interface LiveMessage {
  type: LiveMessageType
  componentId: string
  action?: string | undefined
  property?: string | undefined
  payload?: unknown
  timestamp?: number | undefined
  userId?: string | undefined
  room?: string | undefined
  // Request-Response system
  requestId?: string | undefined
  responseId?: string | undefined
  expectResponse?: boolean | undefined
}

/**
 * Payload de cada mensagem cliente → servidor, por `type`.
 *
 * O wire format é o mesmo de sempre; este mapa só descreve o que o servidor
 * aceita depois da validação de forma em `parseClientMessage`
 * (`protocol/validation.ts`).
 */
export interface ClientMessagePayloads {
  COMPONENT_MOUNT: {
    component: string
    props?: Record<string, unknown> | undefined
    room?: string | undefined
    /** Ignorado pelo servidor (userId vem só da autenticação). */
    userId?: string | undefined
    debugLabel?: string | undefined
    /** O cliente entende listas enviadas como operações (`{ $list }` no STATE_DELTA). */
    listOps?: boolean | undefined
  }
  COMPONENT_UNMOUNT: unknown
  COMPONENT_SYNC: unknown
  /** Resposta a um `STATE_SIGNATURE { patches: true }`. */
  SIGNATURE_PATCHES: {
    /** Passa a receber (ou deixa de receber) as renovações como remendo. */
    accept: boolean
    /** O remendo não encaixou, ou não coube no navegador: manda já a assinatura inteira. */
    resend?: boolean | undefined
  }
  COMPONENT_REHYDRATE: {
    component: string
    signedState: SignedState
    room?: string | undefined
    /** Ignorado pelo servidor (userId vem só da autenticação). */
    userId?: string | undefined
    listOps?: boolean | undefined
  }
  /** Payload da action: formato definido por cada componente (valide com `actionSchemas`). */
  CALL_ACTION: unknown
  PROPERTY_UPDATE: { value: unknown }
  AUTH: LiveAuthCredentials | undefined
  ROOM_JOIN: { roomId?: string | undefined; initialState?: unknown | undefined } | undefined
  ROOM_LEAVE: { roomId?: string | undefined } | undefined
  ROOM_EMIT: { roomId?: string | undefined; event: string; data?: unknown | undefined }
  ROOM_STATE_SET: { roomId?: string | undefined; state: Record<string, unknown> }
  ROOM_STATE_GET: { roomId?: string | undefined } | undefined
  /** Uploads usam campos no topo da mensagem (ver `ClientFileUpload*`). */
  FILE_UPLOAD_START: unknown
  FILE_UPLOAD_CHUNK: unknown
  FILE_UPLOAD_COMPLETE: unknown
}

/** Tipos de mensagem que o cliente pode enviar. */
export type ClientMessageType = keyof ClientMessagePayloads

/** Campos de envelope comuns a toda mensagem do cliente. */
export interface ClientMessageEnvelope {
  componentId?: string | undefined
  requestId?: string | undefined
  responseId?: string | undefined
  expectResponse?: boolean | undefined
  timestamp?: number | undefined
  /** Enviado por clientes antigos; o servidor NUNCA confia nele. */
  userId?: string | undefined
  room?: string | undefined
}

/** Campo vindo da rede ainda não validado (quem consome valida). */
export type UntrustedFields<T> = { [K in keyof T]?: unknown }

type WithComponent = { componentId: string }

/** Mensagens de sala: `roomId` normalizado (topo da mensagem ou `payload.roomId`). */
type RoomVariant<K extends 'ROOM_JOIN' | 'ROOM_LEAVE' | 'ROOM_EMIT' | 'ROOM_STATE_SET' | 'ROOM_STATE_GET'> =
  ClientMessageEnvelope & WithComponent & { type: K; roomId: string; payload: ClientMessagePayloads[K] }

/**
 * Mensagem cliente → servidor já validada (união discriminada por `type`).
 * Produzida por `parseClientMessage`; nunca construa a partir de JSON cru.
 */
export type ClientMessage =
  | (ClientMessageEnvelope & { type: 'COMPONENT_MOUNT'; payload: ClientMessagePayloads['COMPONENT_MOUNT'] })
  | (ClientMessageEnvelope & WithComponent & { type: 'COMPONENT_UNMOUNT'; payload?: unknown })
  // O cliente notou que ficou para trás (operação de lista que não encaixa) e pede o estado inteiro.
  | (ClientMessageEnvelope & WithComponent & { type: 'COMPONENT_SYNC'; payload?: unknown })
  | (ClientMessageEnvelope &
      WithComponent & { type: 'SIGNATURE_PATCHES'; payload: ClientMessagePayloads['SIGNATURE_PATCHES'] })
  | (ClientMessageEnvelope &
      WithComponent & { type: 'COMPONENT_REHYDRATE'; payload: ClientMessagePayloads['COMPONENT_REHYDRATE'] })
  | (ClientMessageEnvelope & WithComponent & { type: 'CALL_ACTION'; action: string; payload?: unknown })
  | (ClientMessageEnvelope &
      WithComponent & { type: 'PROPERTY_UPDATE'; property: string; payload: ClientMessagePayloads['PROPERTY_UPDATE'] })
  | (ClientMessageEnvelope & { type: 'AUTH'; payload: ClientMessagePayloads['AUTH'] })
  | RoomVariant<'ROOM_JOIN'>
  | RoomVariant<'ROOM_LEAVE'>
  | RoomVariant<'ROOM_EMIT'>
  | RoomVariant<'ROOM_STATE_SET'>
  | RoomVariant<'ROOM_STATE_GET'>
  // Uploads: os campos são validados um a um pelo FileUploadManager (que devolve
  // mensagens de erro específicas); aqui só o envelope é garantido.
  | (ClientMessageEnvelope &
      UntrustedFields<Omit<FileUploadStartMessage, 'type' | 'componentId' | 'requestId'>> & {
        type: 'FILE_UPLOAD_START'
        payload?: unknown
      })
  | (ClientMessageEnvelope &
      UntrustedFields<Omit<FileUploadChunkMessage, 'type' | 'componentId' | 'requestId'>> & {
        type: 'FILE_UPLOAD_CHUNK'
        payload?: unknown
      })
  | (ClientMessageEnvelope &
      UntrustedFields<Omit<FileUploadCompleteMessage, 'type' | 'componentId' | 'requestId'>> & {
        type: 'FILE_UPLOAD_COMPLETE'
        payload?: unknown
      })

/** Estreita `ClientMessage` para um `type` específico. */
export type ClientMessageOf<K extends ClientMessageType> = Extract<ClientMessage, { type: K }>

/** Mensagens que o `ComponentRegistry.handleMessage` processa. */
export type RegistryClientMessage = ClientMessageOf<
  'COMPONENT_MOUNT' | 'COMPONENT_UNMOUNT' | 'COMPONENT_SYNC' | 'SIGNATURE_PATCHES' | 'CALL_ACTION' | 'PROPERTY_UPDATE'
>

// ===== Server → Client Messages =====

export interface WebSocketResponse {
  type:
    | 'MESSAGE_RESPONSE'
    | 'CONNECTION_ESTABLISHED'
    // O token de retomada desta conexão mudou
    | 'RESUME_TOKEN'
    | 'ERROR'
    | 'BROADCAST'
    | 'ACTION_RESPONSE'
    | 'COMPONENT_MOUNTED'
    | 'COMPONENT_REHYDRATED'
    | 'STATE_UPDATE'
    | 'STATE_DELTA'
    | 'STATE_REHYDRATED'
    | 'STATE_SIGNATURE'
    | 'FILE_UPLOAD_PROGRESS'
    | 'FILE_UPLOAD_COMPLETE'
    | 'FILE_UPLOAD_ERROR'
    | 'FILE_UPLOAD_START_RESPONSE'
    | 'COMPONENT_PONG'
    // Resposta ao heartbeat `PING` do cliente
    | 'PONG'
    // Auth system response
    | 'AUTH_RESPONSE'
    // Room system responses
    | 'ROOM_EVENT'
    | 'ROOM_STATE'
    | 'ROOM_SYSTEM'
    | 'ROOM_JOINED'
    | 'ROOM_LEFT'
  originalType?: string | undefined
  componentId?: string | undefined
  success?: boolean | undefined
  /** Resultado de mount/action/rehydrate — `unknown`: o cliente estreita conforme o `type`. */
  result?: unknown
  // Request-Response system
  requestId?: string | undefined
  responseId?: string | undefined
  error?: string | undefined
  /** Código estável do erro (ver `LiveErrorCode`). */
  code?: AnyLiveErrorCode | undefined
  /** ERROR: o servidor desmontou o componente (o usuário mudou e perdeu o acesso). */
  unmounted?: boolean | undefined
  timestamp?: number | undefined
  connectionId?: string | undefined
  /** BROADCAST: a sala em que foi dito. */
  room?: string | undefined
  payload?: unknown
  // File upload specific fields
  uploadId?: string | undefined
  chunkIndex?: number | undefined
  totalChunks?: number | undefined
  bytesUploaded?: number | undefined
  totalBytes?: number | undefined
  progress?: number | undefined
  filename?: string | undefined
  fileUrl?: string | undefined
  // Re-hydration specific fields
  signedState?: unknown
  oldComponentId?: string | undefined
  newComponentId?: string | undefined
}

// ===== Room Messages =====

export interface RoomMessage {
  type: 'ROOM_JOIN' | 'ROOM_LEAVE' | 'ROOM_EMIT' | 'ROOM_STATE_SET' | 'ROOM_STATE_GET'
  componentId: string
  roomId: string
  event?: string | undefined
  data?: unknown
  requestId?: string | undefined
  timestamp: number
}

// ===== Component State Types =====

export interface ComponentState {
  [key: string]: unknown
}

export interface BroadcastMessage {
  type: string
  payload: unknown
  room?: string | undefined
  excludeUser?: string | undefined
}

// ===== Client-Side Component Instance =====

export interface LiveComponentInstance<TState = ComponentState, TActions = Record<string, Function>> {
  id: string
  state: TState
  call: <T extends keyof TActions>(action: T, ...args: unknown[]) => Promise<unknown>
  set: <K extends keyof TState>(property: K, value: TState[K]) => void
  loading: boolean
  errors: Record<string, string>
  connected: boolean
  room?: string | undefined
}

// ===== Client WebSocket Types =====

export interface WebSocketMessage {
  type: string
  componentId?: string | undefined
  action?: string | undefined
  payload?: unknown
  timestamp?: number | undefined
  userId?: string | undefined
  room?: string | undefined
  requestId?: string | undefined
  responseId?: string | undefined
  expectResponse?: boolean | undefined
}

// ===== Hybrid State Types =====

export interface HybridState<T> {
  data: T
  validation: StateValidation
  conflicts: StateConflict[]
  status: 'synced' | 'conflict' | 'disconnected'
}

export interface StateValidation {
  checksum: string
  version: number
  source: 'client' | 'server' | 'mount'
  timestamp: number
}

export interface StateConflict {
  property: string
  clientValue: unknown
  serverValue: unknown
  timestamp: number
  resolved: boolean
}

export interface HybridComponentOptions {
  fallbackToLocal?: boolean | undefined
  room?: string | undefined
  userId?: string | undefined
  autoMount?: boolean | undefined
  debug?: boolean | undefined

  // Component lifecycle callbacks
  onConnect?: () => void
  onMount?: () => void
  onRehydrate?: () => void
  onDisconnect?: () => void
  onError?: (error: string) => void
  onStateChange?: (newState: unknown, oldState: unknown) => void
}

// ===== Server Room Handle =====

/**
 * Options for the proxy-side `emit()` call.
 *
 * By default, when a `LiveComponent` emits through `$room(...).emit()`, the
 * calling component is excluded from receiving its own event. This matches
 * "broadcast to everyone else" semantics and is the historical behaviour.
 *
 * Set `includeSelf: true` to also deliver the event to the caller's own
 * `room.on()` handlers — useful when using an emit as a state-sync trigger
 * that should rebuild the caller's local view as well.
 *
 * Note: this option only affects the proxy path. `LiveRoom.emit()` called
 * from inside a room subclass method already delivers to every subscriber.
 */
export interface RoomEmitOptions {
  /** When true, the calling component also receives the event. Default: false. */
  includeSelf?: boolean | undefined
}

export interface ServerRoomHandle<TState = Record<string, unknown>, TEvents extends object = Record<string, unknown>> {
  readonly id: string
  readonly state: TState
  join: (initialState?: TState) => void
  leave: () => void
  emit: <K extends keyof TEvents>(event: K, data: TEvents[K], options?: RoomEmitOptions) => number
  on: <K extends keyof TEvents>(event: K, handler: (data: TEvents[K]) => void) => () => void
  setState: (updates: Partial<TState>) => void
}

export interface ServerRoomProxy<TState = Record<string, unknown>, TEvents extends object = Record<string, unknown>> {
  (roomId: string): ServerRoomHandle<TState, TEvents>
  readonly id: string | undefined
  readonly state: TState
  join: (initialState?: TState) => void
  leave: () => void
  emit: <K extends keyof TEvents>(event: K, data: TEvents[K], options?: RoomEmitOptions) => number
  on: <K extends keyof TEvents>(event: K, handler: (data: TEvents[K]) => void) => () => void
  setState: (updates: Partial<TState>) => void
}

// ===== File Upload Types =====

export interface FileChunkData {
  uploadId: string
  filename: string
  fileType: string
  fileSize: number
  chunkIndex: number
  totalChunks: number
  chunkSize: number
  data: string
  hash?: string | undefined
}

export interface FileUploadStartMessage {
  type: 'FILE_UPLOAD_START'
  componentId: string
  uploadId: string
  filename: string
  fileType: string
  fileSize: number
  chunkSize?: number | undefined
  /** Maior pedaço que o cliente pode enviar, se o tamanho variar (upload adaptativo). Default: `chunkSize`. */
  maxChunkSize?: number | undefined
  requestId?: string | undefined
}

export interface FileUploadChunkMessage {
  type: 'FILE_UPLOAD_CHUNK'
  componentId: string
  uploadId: string
  chunkIndex: number
  totalChunks: number
  data: string | Buffer
  hash?: string | undefined
  requestId?: string | undefined
}

export interface BinaryChunkHeader {
  type: 'FILE_UPLOAD_CHUNK'
  componentId: string
  uploadId: string
  chunkIndex: number
  totalChunks: number
  requestId?: string | undefined
}

export interface FileUploadCompleteMessage {
  type: 'FILE_UPLOAD_COMPLETE'
  componentId: string
  uploadId: string
  requestId?: string | undefined
}

export interface FileUploadProgressResponse {
  type: 'FILE_UPLOAD_PROGRESS'
  componentId: string
  uploadId: string
  chunkIndex: number
  totalChunks: number
  bytesUploaded: number
  totalBytes: number
  progress: number
  requestId?: string | undefined
  timestamp: number
}

export interface FileUploadCompleteResponse {
  type: 'FILE_UPLOAD_COMPLETE'
  componentId: string
  uploadId: string
  success: boolean
  filename?: string | undefined
  fileUrl?: string | undefined
  error?: string | undefined
  requestId?: string | undefined
  timestamp: number
}

export interface ActiveUpload {
  uploadId: string
  componentId: string
  filename: string
  fileType: string
  fileSize: number
  totalChunks: number
  receivedChunks: Map<number, string | Buffer>
  bytesReceived: number
  startTime: number
  lastChunkTime: number
  tempFilePath?: string | undefined
  /** connectionId que iniciou o upload — só ela pode enviar chunks / completar */
  ownerConnectionId?: string | undefined
  /** de quem é o limite de uploads simultâneos: usuário logado ou endereço */
  clientKey?: string | undefined
  /** tamanho de chunk acordado no start (validado pelo server) */
  chunkSize?: number | undefined
  /** maior pedaço aceito; igual a `chunkSize` se o cliente não declarou outro */
  maxChunkSize?: number | undefined
}

// ===== Component Definition =====

/** Instância de componente com o state apagado (registries guardam classes heterogêneas). */
type LiveComponentLike = LiveComponent<object, object>

export interface ComponentDefinition<TState = ComponentState> {
  name: string
  initialState: TState
  component: new (
    initialState: TState,
    ws: GenericWebSocket,
    options?: { room?: string; userId?: string },
  ) => LiveComponentLike
}
