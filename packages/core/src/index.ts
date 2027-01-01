// @fluxstack/live - Main Entry Point
//
// Framework-agnostic Live Components for real-time server-client state synchronization.

// ===== LiveServer (main entry) =====
export { LiveServer, type LiveServerOptions } from './server/LiveServer'

// ===== LiveComponent Base Class =====
export { LiveComponent, EMIT_OVERRIDE_KEY } from './component/LiveComponent'
export type { LiveComponentUpload } from './component/LiveComponent'
export type { ActionCaller } from './component/managers/ActionSecurityManager'
export type { LiveLogOutput } from './debug/log'
export type { LiveRefusal, WrapAction } from './component/ComponentRegistry'

// ===== Transport Types (for adapter authors) =====
export type {
  GenericWebSocket,
  LiveWSData,
  FluxStackWebSocket,
  FluxStackWSData,
  LiveTransport,
  WebSocketConfig,
  HttpRouteDefinition,
  HttpRequest,
  HttpResponse,
  RawHttpRoute,
} from './transport/types'
export { SseConnectionHub, SSE_SESSION_HEADER, DEFAULT_SSE_PATH, formatSseEvent } from './transport/sse'
export { HttpPollingHub, DEFAULT_HTTP_POLLING_PATH } from './transport/http-polling'
export type { HttpPollingTransportOptions, HttpPollFrame, HttpPollResponse } from './transport/http-polling'
export { LIVE_SESSION_HEADER } from './transport/http-common'
export type { SseTransportOptions } from './transport/sse'
export { nodeToFetchRequest, writeFetchResponse, handleNodeWithFetch } from './transport/node-bridge'
export type { NodeRequestLike, NodeResponseLike } from './transport/node-bridge'
export {
  queueWsMessage,
  sendImmediate,
  sendBinaryImmediate,
  getBatcherStats,
  setResyncHandler,
} from './transport/WsSendBatcher'

// ===== Protocol Messages =====
export type {
  LiveMessage,
  WebSocketResponse,
  RoomMessage,
  ComponentState,
  BroadcastMessage,
  ComponentDefinition,
  LiveComponentInstance,
  ServerRoomHandle,
  ServerRoomProxy,
  FileChunkData,
  FileUploadStartMessage,
  FileUploadChunkMessage,
  FileUploadCompleteMessage,
  FileUploadProgressResponse,
  FileUploadCompleteResponse,
  BinaryChunkHeader,
  ActiveUpload,
  HybridState,
  HybridComponentOptions,
  WebSocketMessage,
  LiveMessageType,
  ClientMessage,
  ClientMessageOf,
  ClientMessageType,
  ClientMessagePayloads,
  ClientMessageEnvelope,
  UntrustedFields,
} from './protocol/messages'
export { LiveError, isLiveError } from './protocol/errors'
export type { LiveErrorCode, AnyLiveErrorCode } from './protocol/errors'
export { encodeBinaryChunk, decodeBinaryChunk } from './protocol/binary'
export { parseClientMessage } from './protocol/validation'
export { PROTOCOL_VERSION, DEFAULT_WS_PATH, DEFAULT_CHUNK_SIZE, MAX_WS_BUFFERED_BYTES } from './protocol/constants'

// ===== Auth System =====
export type {
  LiveAuthCredentials,
  LiveAuthSession,
  LiveAuthUser,
  LiveAuthContext,
  LiveAuthProvider,
  LiveComponentAuth,
  LiveComponentAuthorize,
  LiveActionAuth,
  LiveActionAuthorize,
  LiveActionAuthMap,
  LiveAuthResult,
} from './auth/types'
export { AuthenticatedContext, AnonymousContext, ANONYMOUS_CONTEXT } from './auth/LiveAuthContext'
export { LiveAuthManager } from './auth/LiveAuthManager'

// ===== Rooms =====
export { RoomEventBus, createTypedRoomEventBus, type EventHandler, type RoomSubscription } from './rooms/RoomEventBus'
export { RoomStateManager, createTypedRoomState, type RoomStateData, type RoomInfo } from './rooms/RoomStateManager'
export { LiveRoomManager } from './rooms/LiveRoomManager'
export type {
  IRoomStorageAdapter,
  IRoomPubSubAdapter,
  RoomStateWrite,
  SharedRoomReply,
  SharedRoomRequest,
} from './rooms/adapters'
export { readSharedRoom } from './rooms/SharedRoom'
export { InMemoryRoomAdapter } from './rooms/InMemoryRoomAdapter'
export { LiveRoom } from './rooms/LiveRoom'
export type {
  LiveRoomClass,
  LiveRoomOptions,
  RoomJoinContext,
  RoomLeaveContext,
  RoomEventContext,
  InferRoomState,
  InferRoomMeta,
  InferRoomEvents,
  InferRoomPresence,
} from './rooms/LiveRoom'
export type { RoomPerson, RoomPersonInfo, RoomPresenceHandle, RoomPresenceOptions } from './rooms/RoomPresence'
export { RoomRegistry } from './rooms/RoomRegistry'
export {
  msgpackCodec,
  jsonCodec,
  resolveCodec,
  buildRoomFrame,
  buildRoomFrameTail,
  prependMemberHeader,
  parseRoomFrame,
  BINARY_ROOM_EVENT,
  BINARY_ROOM_STATE,
  type RoomCodec,
  type RoomCodecOption,
} from './rooms/RoomCodec'

// ===== Debug & Logging =====
export {
  liveLog,
  liveWarn,
  registerComponentLogging,
  unregisterComponentLogging,
  type LiveLogCategory,
  type LiveLogConfig,
} from './debug/LiveLogger'

// ===== Security =====
export { StateSignatureManager, type SignedState, type StateSignatureConfig } from './security/StateSignature'
export type { PatchOp, SignaturePatch, SignatureRenewal } from './security/SignedPatches'

// ===== Performance =====
export {
  PerformanceMonitor,
  type ComponentPerformanceMetrics,
  type PerformanceAlert,
  type PerformanceConfig,
} from './monitoring/PerformanceMonitor'

// ===== Connection =====
export {
  WebSocketConnectionManager,
  type ConnectionConfig,
  type ConnectionMetrics,
  type ConnectionHealth,
} from './connection/WebSocketConnectionManager'
export { ConnectionRateLimiter, RateLimiterRegistry } from './connection/RateLimiter'

// ===== File Upload =====
export { FileUploadManager, type FileUploadConfig } from './upload/FileUploadManager'

// ===== Component Registry =====
export {
  ComponentRegistry,
  type ComponentMetadata,
  type ComponentMetrics,
  type StateMigration,
} from './component/ComponentRegistry'

// ===== DI Context =====
export {
  setLiveComponentContext,
  getLiveComponentContext,
  type LiveComponentContext,
  type LiveRoomManagerInterface,
} from './component/context'

// ===== Cluster Adapter =====
export type {
  IClusterAdapter,
  ClusterComponentState,
  ClusterSingletonOwner,
  ClusterSingletonClaim,
  ClusterActionRequest,
  ClusterActionResponse,
  ClusterDeltaHandler,
} from './cluster'

// ===== ID Generation =====
export { generateId } from './utils/generateId'

// ===== Type Utilities =====
export type {
  ClientAction,
  ClientActions,
  ActionCallArgs,
  ActionCallResult,
  OwnMethodNames,
  ExtractActions,
  ActionNames,
  ActionPayload,
  ActionReturn,
  InferComponentState,
  InferPrivateState,
  TypedCall,
  TypedCallAndWait,
  TypedSetValue,
  UseTypedLiveComponentReturn,
} from './component/types'
