const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const ID_LENGTH = 8
const BUFFER_SIZE = 8192

const buffer = new Uint8Array(BUFFER_SIZE)
const bufferView = new DataView(buffer.buffer)
let offset = BUFFER_SIZE

/**
 * Generate a compact, cryptographically random ID.
 * 8 chars × 64-char alphabet = ~48 bits of entropy (281 trillion combinations).
 */
export function generateId(): string {
  if (offset + ID_LENGTH > BUFFER_SIZE) {
    crypto.getRandomValues(buffer)
    offset = 0
  }
  let id = ''
  for (let i = 0; i < ID_LENGTH; i++) id += ALPHABET.charAt(bufferView.getUint8(offset++) & 63)
  return id
}
