// @fluxstack/live - Protocol Constants

/** Current protocol version */
export const PROTOCOL_VERSION = 1

/** Default WebSocket path */
export const DEFAULT_WS_PATH = '/api/live/ws'

/** Default chunk size for file uploads (64KB) */
export const DEFAULT_CHUNK_SIZE = 64 * 1024

/** Default rate limit: max tokens per connection */
export const DEFAULT_RATE_LIMIT_MAX_TOKENS = 300

/** Default rate limit: tokens refilled per second */
export const DEFAULT_RATE_LIMIT_REFILL_RATE = 150

/** Maximum incoming WebSocket message size (100MB) */
/**
 * Tamanho máximo (bytes/caracteres) de um frame recebido. Era 100MB — suficiente
 * para um único cliente consumir muita memória com poucos frames. Uploads são
 * fatiados em chunks de 64KB, então 4MB sobra. Configurável via
 * `LiveServerOptions.maxMessageSize`.
 */
export const MAX_MESSAGE_SIZE = 4 * 1024 * 1024
/**
 * Bytes parados para um cliente WebSocket que não está lendo. Acima disso a conexão é encerrada (1008) e
 * ele volta com o estado inteiro. É o mesmo limite do Bun, que passa a descartar mensagens.
 */
export const MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024
/** Limites aceitos para o chunkSize de upload declarado pelo cliente. */
export const MIN_UPLOAD_CHUNK_SIZE = 1
export const MAX_UPLOAD_CHUNK_SIZE = 1024 * 1024

/** Maximum room state size (10MB) */
export const MAX_ROOM_STATE_SIZE = 10 * 1024 * 1024

/** Maximum rooms a single connection can create/join */
export const MAX_ROOMS_PER_CONNECTION = 50

/** Maximum room name length */
export const MAX_ROOM_NAME_LENGTH = 64

/** Room name validation regex */
export const ROOM_NAME_REGEX = /^[a-zA-Z0-9_:.-]{1,64}$/

/** Maximum JSON nesting depth for incoming messages */
export const MAX_JSON_DEPTH = 32

/** Maximum outgoing message queue size per WebSocket connection (backpressure) */
export const MAX_QUEUE_SIZE = 1000

/** Default nonce TTL for state signature replay protection (5 minutes) */
export const DEFAULT_NONCE_TTL = 5 * 60 * 1000
