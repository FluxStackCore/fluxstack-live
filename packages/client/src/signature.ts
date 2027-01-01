// @fluxstack/live/client - keeping the newest signature of a component
//
// With `stateSignature.renewAsPatch` on the server, a renewed signature may come as a patch over the
// signed text this side already has. The client, React and Vue all read it here.

import type { SignedState, WebSocketResponse } from '@fluxstack/live'
import { isRecord, isSignedState, readStateSignature, type SignaturePatchesPayload } from './protocol'

/** Patches already on the way when one does not fit do not fit either: one request for all of them. */
const RESEND_AFTER_MS = 5000

export interface SignatureReader {
  /**
   * Reads a `STATE_SIGNATURE`. `current` is the signature this side has now. `keep` stores the new one
   * and returns `false` if the browser did not save it; `large` marks the uncompressed copy, which is
   * not worth saving when the browser is running out of room.
   */
  read(
    message: WebSocketResponse,
    current: SignedState | null | undefined,
    keep: (signed: SignedState, large: boolean) => boolean,
  ): void
  /** The component was mounted again, or its whole state arrived: the server may ask again. */
  arrived(): void
}

/** One per component on the screen. `answer` sends `clientMessages.signaturePatches(componentId, payload)`. */
export function signatureReader(answer: (payload: SignaturePatchesPayload) => void): SignatureReader {
  let accepted = false
  /** The browser has no room for the uncompressed text. */
  let refused = false
  let askedAt: number | null = null

  return {
    read(message, current, keep) {
      if (message.type !== 'STATE_SIGNATURE' || !isRecord(message.payload)) return
      const { patch, plain, patches } = message.payload
      if (isRecord(patch)) {
        const next = applySignaturePatch(current, patch)
        if (next && keep(next, false)) return
        // Did not fit what is here: nothing is stored. Was not saved: what the browser has is older, and a
        // reload would resume it; the whole signature is compressed and may still fit.
        if (next) refused = true
        if (askedAt !== null && Date.now() - askedAt < RESEND_AFTER_MS) return
        askedAt = Date.now()
        answer({ accept: !refused, resend: true })
        return
      }

      const signed = readStateSignature(message)
      if (!signed) return
      askedAt = null
      if (isRecord(plain) && !refused) {
        const whole = { ...signed, ...plain, compressed: false }
        if (isSignedState(whole) && keep(whole, true)) return
        refused = true
        answer({ accept: false })
      }
      keep(signed, false)
      if (patches === true && !accepted && !refused) {
        accepted = true
        answer({ accept: true })
      }
    },
    arrived() {
      accepted = false
      askedAt = null
    },
  }
}

/** `null`: the patch is not over this text, or is malformed. */
function applySignaturePatch(
  current: SignedState | null | undefined,
  patch: Record<string, unknown>,
): SignedState | null {
  const { base, ops, len, timestamp, version, nonce, signature } = patch
  // The signature covers the text: the same one means the very text the server has in mind.
  if (!current || current.compressed || current.encrypted || current.signature !== base) return null
  if (!Array.isArray(ops)) return null
  let data = ''
  for (const op of ops as unknown[]) {
    if (typeof op === 'string') data += op
    else if (Array.isArray(op) && typeof op[0] === 'number' && typeof op[1] === 'number')
      data += current.data.slice(op[0], op[0] + op[1])
    else return null
  }
  if (data.length !== len) return null
  const next = { ...current, data, timestamp, version, nonce, signature }
  return isSignedState(next) ? next : null
}
