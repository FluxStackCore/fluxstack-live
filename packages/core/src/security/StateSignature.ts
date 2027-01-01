// @fluxstack/live - State Signature (HMAC-SHA256)
//
// Cryptographic state signing for secure client-side persistence.
// Supports: key rotation, compression (gzip), encryption (AES-256-GCM, AEAD),
// hybrid anti-replay nonces (stateless HMAC + replay detection), state backups, and state migrations.

import {
  createHmac,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual as cryptoTimingSafeEqual,
} from 'crypto'
import { gzipSync, gunzipSync } from 'zlib'
import { liveLog, liveWarn } from '../debug/LiveLogger'
import { errorMessage } from '../utils/errors'

export interface SignedState {
  data: string
  signature: string
  timestamp: number
  version: number
  componentId: string
  nonce?: string | undefined
  compressed?: boolean
  encrypted?: boolean
}

export interface StateSignatureConfig {
  /** HMAC secret for signing. Defaults to env LIVE_STATE_SECRET or a random key. */
  secret?: string
  /** Enable key rotation */
  rotationEnabled?: boolean
  /** Key rotation interval in ms */
  rotationInterval?: number
  /** Enable compression */
  compressionEnabled?: boolean
  /**
   * Enable encryption. The key belongs to this process: after a restart, or on another server, the state
   * does not open even with the same `secret`, and the client mounts from scratch.
   */
  encryptionEnabled?: boolean
  /** Enable anti-replay nonces (hybrid: stateless HMAC + replay detection) */
  nonceEnabled?: boolean
  /** Maximum state age in ms. Default: 1800000 (30 minutes) */
  maxStateAge?: number
  /** Enable state backups */
  backupEnabled?: boolean
  /** Max state backups to keep */
  maxBackups?: number
  /** Nonce TTL in ms. Nonces older than this are rejected. Default: 10000 (10 seconds) */
  nonceTTL?: number
  /**
   * Renovação do `signedState` depois de mudanças de estado (ms). O servidor
   * re-assina no máximo uma vez por janela por componente (leading + trailing)
   * e envia `STATE_SIGNATURE { signedState }`, para a re-hidratação retomar do
   * estado mais recente e não do snapshot do mount. `0` desliga. Default: 1000.
   */
  renewInterval?: number
  /**
   * Send a renewed signature as a patch over the signed text the client already has, instead of the
   * whole state. In exchange the client keeps that text uncompressed: the record in `localStorage` and
   * the message that resumes a component get about 4 times larger, more if the text repeats itself. A
   * client that does not understand patches, an encrypted state (`encryptionEnabled`) and a signed
   * state over 512 KB, or over half of `maxMessageSize`, keep receiving the whole one. Default: false.
   */
  renewAsPatch?: boolean
}

interface StateBackup {
  signedState: SignedState
  backedUpAt: number
}

/**
 * Exatamente o que `toString('base64')` produz. O `Buffer.from` pula o que não é base64, e a assinatura não cobre
 * `compressed` nem `encrypted`, que vêm do navegador: um JSON assinado seria lido como se fosse outro texto.
 */
function isBase64(text: string): boolean {
  return text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)
}

export class StateSignatureManager {
  private secret: Buffer
  private previousSecrets: Buffer[] = []
  private rotationTimer?: ReturnType<typeof setInterval>
  private stateBackups = new Map<string, StateBackup[]>()
  private config: Required<StateSignatureConfig>
  private encryptionSalt: Buffer
  private cachedEncryptionKey: Buffer | null = null
  /** Chaves de antes das rotações: o que `previousSecrets` ainda aceita também tem de abrir. */
  private previousEncryptionKeys: Buffer[] = []
  /** Replay detection: nonce → timestamp when it was first seen. Cleaned every 60s. */
  private usedNonces = new Map<string, number>()
  private nonceCleanupTimer?: ReturnType<typeof setInterval>
  /** Maximum number of nonces to keep in the replay detection map. */
  private static readonly MAX_NONCES = 100_000
  /**
   * Replay protection high-water mark (fixes #4).
   *
   * When the nonce map is capped and we evict entries to make room, the evicted
   * nonces may still be within their TTL — a naive eviction would open a replay
   * window. Instead, we track the newest timestamp we ever evicted and reject any
   * subsequent nonce whose own `ts` (embedded in the nonce itself) is at or
   * before that mark. This makes eviction fail-closed: once we drop a nonce, we
   * treat the entire window up to that point as "already seen".
   *
   * Starts at 0; only advances forward. Reset by shutdown/new instance.
   */
  private evictionHighWaterMark = 0

  constructor(config: StateSignatureConfig = {}) {
    const defaultSecret = typeof process !== 'undefined' ? process.env?.LIVE_STATE_SECRET : undefined

    this.config = {
      secret: config.secret ?? defaultSecret ?? '',
      rotationEnabled: config.rotationEnabled ?? false,
      rotationInterval: config.rotationInterval ?? 24 * 60 * 60 * 1000,
      compressionEnabled: config.compressionEnabled ?? true,
      encryptionEnabled: config.encryptionEnabled ?? false,
      nonceEnabled: config.nonceEnabled ?? false,
      maxStateAge: config.maxStateAge ?? 30 * 60 * 1000,
      backupEnabled: config.backupEnabled ?? true,
      maxBackups: config.maxBackups ?? 3,
      nonceTTL: config.nonceTTL ?? 5 * 60 * 1000,
      renewInterval: config.renewInterval ?? 1000,
      renewAsPatch: config.renewAsPatch ?? false,
    }

    // Generate random secret if none provided
    if (!this.config.secret) {
      this.config.secret = randomBytes(32).toString('hex')
      liveWarn(
        'state',
        null,
        'No LIVE_STATE_SECRET provided. Using random key (state will not persist across restarts).',
      )
    }

    this.secret = Buffer.from(this.config.secret, 'utf-8')
    this.encryptionSalt = randomBytes(16)

    if (this.config.rotationEnabled) {
      this.setupKeyRotation()
    }

    if (this.config.nonceEnabled) {
      this.nonceCleanupTimer = setInterval(() => this.cleanupNonces(), this.config.nonceTTL + 10 * 1000)
    }
  }

  /**
   * Generate a hybrid nonce: `timestamp:random:HMAC(timestamp:random, secret)`
   * Self-validating via HMAC, unique via random bytes, replay-tracked via Map.
   */
  private generateNonce(): string {
    const ts = Date.now().toString()
    const rand = randomBytes(8).toString('hex')
    const payload = `${ts}:${rand}`
    const mac = createHmac('sha256', this.secret).update(payload).digest('hex').slice(0, 16)
    return `${ts}:${rand}:${mac}`
  }

  /**
   * Validate a hybrid nonce: check format, HMAC, and TTL.
   */
  private validateNonce(nonce: string): { valid: boolean; error?: string | undefined } {
    const parts = nonce.split(':')
    if (parts.length !== 3) return { valid: false, error: 'Malformed nonce' }

    const [ts, rand, mac] = parts
    // Inalcançável (length === 3 acima); só estreita os tipos.
    if (ts === undefined || rand === undefined || mac === undefined) return { valid: false, error: 'Malformed nonce' }
    const timestamp = Number(ts)

    if (Number.isNaN(timestamp)) return { valid: false, error: 'Malformed nonce timestamp' }

    // Check TTL
    const age = Date.now() - timestamp
    if (age > this.config.nonceTTL) {
      return { valid: false, error: 'Nonce expired' }
    }
    if (age < -30000) {
      // Nonce from the future (>30s clock skew) — reject
      return { valid: false, error: 'Nonce timestamp in the future' }
    }

    // Fail-closed replay protection: if the nonce predates the eviction
    // high-water mark, we can no longer prove it's unused — reject it.
    // See `evictionHighWaterMark` for rationale.
    if (timestamp <= this.evictionHighWaterMark) {
      return { valid: false, error: 'Nonce predates replay-protection window' }
    }

    // Verify HMAC — try current key first, then previous keys (rotation)
    const payload = `${ts}:${rand}`
    const expectedMac = createHmac('sha256', this.secret).update(payload).digest('hex').slice(0, 16)
    if (this.timingSafeEqual(mac, expectedMac)) {
      return { valid: true }
    }

    for (const prevSecret of this.previousSecrets) {
      const prevMac = createHmac('sha256', prevSecret).update(payload).digest('hex').slice(0, 16)
      if (this.timingSafeEqual(mac, prevMac)) {
        return { valid: true }
      }
    }

    return { valid: false, error: 'Invalid nonce signature' }
  }

  /** Assinatura de um texto curto do próprio servidor. */
  signText(text: string): string {
    return createHmac('sha256', this.secret).update(`text:${text}`).digest('hex')
  }

  verifyText(text: string, signature: string): boolean {
    return [this.secret, ...this.previousSecrets].some((secret) =>
      this.timingSafeEqual(signature, createHmac('sha256', secret).update(`text:${text}`).digest('hex')),
    )
  }

  /** Janela de renovação do signedState em ms (`0` = desligado). Ver `StateSignatureConfig.renewInterval`. */
  get renewInterval(): number {
    const v = this.config.renewInterval
    return Number.isFinite(v) && v > 0 ? v : 0
  }

  /** Renovações como remendo. Cifrado, o texto muda inteiro a cada vez: não há o que remendar. */
  get renewsAsPatch(): boolean {
    return this.config.renewAsPatch && !this.config.encryptionEnabled
  }

  /** Validade de um estado assinado, em ms. */
  get maxStateAge(): number {
    return this.config.maxStateAge
  }

  signState(
    componentId: string,
    state: Record<string, unknown>,
    version: number,
    options?: { compress?: boolean; backup?: boolean },
  ): SignedState {
    let dataStr = JSON.stringify(state)
    let compressed = false
    let encrypted = false

    // Compression
    if (options?.compress ?? this.config.compressionEnabled) {
      const packed = this.pack(dataStr)
      if (packed !== null) {
        dataStr = packed
        compressed = true
      }
    }

    // Encryption — AES-256-GCM (AEAD): the auth tag detects any tampering of the
    // ciphertext on decrypt. (Was AES-256-CBC, which is malleable and unauthenticated.)
    // Wire format: ivB64:tagB64:ciphertextB64 (12-byte IV, 16-byte tag).
    if (this.config.encryptionEnabled) {
      const iv = randomBytes(12)
      const key = this.deriveEncryptionKey()
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      let encryptedData = cipher.update(dataStr, 'utf-8', 'base64')
      encryptedData += cipher.final('base64')
      const tag = cipher.getAuthTag()
      dataStr = iv.toString('base64') + ':' + tag.toString('base64') + ':' + encryptedData
      encrypted = true
    }

    // Stateless nonce
    const nonce = this.config.nonceEnabled ? this.generateNonce() : undefined

    const signedState: SignedState = {
      data: dataStr,
      signature: '',
      timestamp: Date.now(),
      version,
      componentId,
      nonce,
      compressed,
      encrypted,
    }

    signedState.signature = this.computeSignature(signedState)

    // Backup
    if (options?.backup ?? this.config.backupEnabled) {
      this.backupState(componentId, signedState)
    }

    return signedState
  }

  /** `null`: pequeno demais, ou não compensa. */
  private pack(text: string): string | null {
    if (text.length <= 1024) return null
    const packed = gzipSync(Buffer.from(text, 'utf-8')).toString('base64')
    return packed.length < text.length * 0.9 ? packed : null
  }

  /** O mesmo estado que `signState(..., { compress: false })` assinou (versão, instante, nonce), comprimido. */
  compressSigned(signedState: SignedState): SignedState {
    const packed = this.pack(signedState.data)
    if (packed === null) return signedState
    const compressed: SignedState = { ...signedState, data: packed, compressed: true }
    compressed.signature = this.computeSignature(compressed)
    return compressed
  }

  validateState(
    signedState: SignedState,
    options?: { skipNonce?: boolean },
  ): { valid: boolean; error?: string | undefined } {
    try {
      // Check max age
      const age = Date.now() - signedState.timestamp
      if (age > this.config.maxStateAge) {
        return { valid: false, error: 'State expired' }
      }

      // Check stateless nonce (HMAC + TTL) — skipped for rehydration
      if (signedState.nonce && this.config.nonceEnabled && !options?.skipNonce) {
        const nonceResult = this.validateNonce(signedState.nonce)
        if (!nonceResult.valid) {
          return { valid: false, error: nonceResult.error }
        }

        // Replay detection: reject if nonce was already used
        if (this.usedNonces.has(signedState.nonce)) {
          return { valid: false, error: 'Nonce already used' }
        }
      }

      // Verify signature with current key
      const expectedSig = this.computeSignature(signedState)
      if (this.timingSafeEqual(signedState.signature, expectedSig)) {
        if (signedState.nonce && this.config.nonceEnabled) {
          this.usedNonces.set(signedState.nonce, Date.now())
          this.evictOldNoncesIfNeeded()
        }
        return { valid: true }
      }

      // Try previous keys (rotation)
      for (const prevSecret of this.previousSecrets) {
        const prevSig = this.computeSignatureWithKey(signedState, prevSecret)
        if (this.timingSafeEqual(signedState.signature, prevSig)) {
          if (signedState.nonce && this.config.nonceEnabled) {
            this.usedNonces.set(signedState.nonce, Date.now())
            this.evictOldNoncesIfNeeded()
          }
          return { valid: true }
        }
      }

      return { valid: false, error: 'Invalid signature' }
    } catch (error) {
      return { valid: false, error: errorMessage(error) }
    }
  }

  extractData(signedState: SignedState): Record<string, unknown> {
    let dataStr = signedState.data

    // Decrypt — AES-256-GCM. The auth tag is verified on final(): any tampering
    // of the ciphertext (or wrong key) throws, so we never return forged plaintext.
    if (signedState.encrypted) {
      const parts = dataStr.split(':')
      const [ivB64, tagB64, encryptedData] = parts
      if (ivB64 === undefined || tagB64 === undefined || encryptedData === undefined) {
        throw new Error('Malformed encrypted state')
      }
      if (parts.length !== 3 || !parts.every(isBase64)) throw new Error('Malformed encrypted state')
      const iv = Buffer.from(ivB64, 'base64')
      const tag = Buffer.from(tagB64, 'base64')
      dataStr = this.decrypt(encryptedData, iv, tag)
    }

    // Decompress
    if (signedState.compressed) {
      if (!isBase64(dataStr)) throw new Error('Malformed compressed state')
      const decompressed = gunzipSync(Buffer.from(dataStr, 'base64'))
      dataStr = decompressed.toString('utf-8')
    }

    return JSON.parse(dataStr)
  }

  private decrypt(data: string, iv: Buffer, tag: Buffer): string {
    let failure: unknown
    for (const key of [this.deriveEncryptionKey(), ...this.previousEncryptionKeys]) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAuthTag(tag)
        return decipher.update(data, 'base64', 'utf-8') + decipher.final('utf-8')
      } catch (error) {
        failure ??= error
      }
    }
    throw failure
  }

  getBackups(componentId: string): SignedState[] {
    return (this.stateBackups.get(componentId) || []).map((b) => b.signedState)
  }

  getLatestBackup(componentId: string): SignedState | null {
    const backups = this.stateBackups.get(componentId)
    if (!backups || backups.length === 0) return null
    const latest = backups[backups.length - 1]
    return latest ? latest.signedState : null
  }

  /** Remove all backups for a component. Call when the component is destroyed. */
  clearBackups(componentId: string): void {
    this.stateBackups.delete(componentId)
  }

  private backupState(componentId: string, signedState: SignedState): void {
    if (!this.stateBackups.has(componentId)) {
      this.stateBackups.set(componentId, [])
    }

    const backups = this.stateBackups.get(componentId)!
    backups.push({ signedState, backedUpAt: Date.now() })

    while (backups.length > this.config.maxBackups) {
      backups.shift()
    }
  }

  private computeSignature(signedState: SignedState): string {
    return this.computeSignatureWithKey(signedState, this.secret)
  }

  private computeSignatureWithKey(signedState: SignedState, key: Buffer): string {
    const payload = `${signedState.componentId}:${signedState.version}:${signedState.timestamp}:${signedState.data}${signedState.nonce ? ':' + signedState.nonce : ''}`
    return createHmac('sha256', key).update(payload).digest('hex')
  }

  private timingSafeEqual(a: string, b: string): boolean {
    // Pad to same length to avoid leaking length info via early return
    const maxLen = Math.max(a.length, b.length)
    const bufA = Buffer.alloc(maxLen)
    const bufB = Buffer.alloc(maxLen)
    Buffer.from(a).copy(bufA)
    Buffer.from(b).copy(bufB)
    // Use top-level imported timingSafeEqual (no runtime require, no fallback)
    return a.length === b.length && cryptoTimingSafeEqual(bufA, bufB)
  }

  private deriveEncryptionKey(): Buffer {
    if (this.cachedEncryptionKey) return this.cachedEncryptionKey
    this.cachedEncryptionKey = scryptSync(this.secret, this.encryptionSalt, 32) as Buffer
    return this.cachedEncryptionKey
  }

  private setupKeyRotation(): void {
    this.rotationTimer = setInterval(() => {
      this.previousSecrets.unshift(this.secret)
      if (this.previousSecrets.length > 3) {
        this.previousSecrets.pop()
      }
      this.secret = randomBytes(32)
      if (this.cachedEncryptionKey) this.previousEncryptionKeys.unshift(this.cachedEncryptionKey)
      this.previousEncryptionKeys.length = Math.min(this.previousEncryptionKeys.length, 3)
      this.cachedEncryptionKey = null
      liveLog('state', null, 'Key rotation completed')
    }, this.config.rotationInterval)
  }

  /** Remove nonces older than nonceTTL + 10s from the replay detection map. */
  private cleanupNonces(): void {
    const cutoff = Date.now() - (this.config.nonceTTL + 10 * 1000)
    for (const [nonce, ts] of this.usedNonces) {
      if (ts < cutoff) this.usedNonces.delete(nonce)
    }
  }

  /**
   * Evict oldest 10% of nonces when the map exceeds MAX_NONCES to prevent
   * unbounded memory growth.
   *
   * Because a raw eviction would open a replay window for evicted nonces that
   * are still within their TTL, we also advance `evictionHighWaterMark` to the
   * newest *embedded* timestamp we drop. Any subsequent nonce whose embedded
   * timestamp is at or before that mark is rejected by `validateNonce` — the
   * entire evicted window is treated as "already seen". Fixes #4.
   *
   * Note: `usedNonces` is keyed by insertion order (oldest-first), but the
   * value stored in the Map is the wall-clock time the nonce was first seen
   * — NOT the embedded timestamp. We parse the embedded ts from each evicted
   * key so the high-water mark is comparable to what `validateNonce` checks.
   */
  private evictOldNoncesIfNeeded(): void {
    if (this.usedNonces.size <= StateSignatureManager.MAX_NONCES) return
    const toRemove = Math.floor(this.usedNonces.size * 0.1)

    // Pass 1: select the keys to evict and compute the new high-water mark from
    // their embedded timestamps. We ADVANCE THE MARK FIRST (before deleting), so
    // that even if this routine were ever made interruptible, a replay of an
    // about-to-be-evicted nonce is already rejected by `validateNonce`'s
    // `timestamp <= evictionHighWaterMark` check. The embedded ts is HMAC-signed,
    // so a client cannot forge it to dodge the mark.
    const keysToEvict: string[] = []
    let newestEvictedTs = this.evictionHighWaterMark
    for (const [key] of this.usedNonces) {
      if (keysToEvict.length >= toRemove) break
      const colonIdx = key.indexOf(':')
      if (colonIdx > 0) {
        const embeddedTs = Number(key.slice(0, colonIdx))
        if (!Number.isNaN(embeddedTs) && embeddedTs > newestEvictedTs) {
          newestEvictedTs = embeddedTs
        }
      }
      keysToEvict.push(key)
    }

    // Fail-closed: advance the mark BEFORE removing the entries.
    if (newestEvictedTs > this.evictionHighWaterMark) {
      this.evictionHighWaterMark = newestEvictedTs
      liveWarn(
        'state',
        null,
        `Nonce map capped at ${StateSignatureManager.MAX_NONCES}; evicting ${keysToEvict.length} entries. Replay-protection window advanced to ts=${newestEvictedTs}. Clients with in-flight state older than this will be rejected.`,
      )
    }

    // Pass 2: now it is safe to delete — the mark already rejects this window.
    for (const key of keysToEvict) this.usedNonces.delete(key)
  }

  shutdown(): void {
    if (this.rotationTimer) clearInterval(this.rotationTimer)
    if (this.nonceCleanupTimer) clearInterval(this.nonceCleanupTimer)
  }
}
