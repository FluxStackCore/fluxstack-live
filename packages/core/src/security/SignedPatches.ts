// @fluxstack/live - a assinatura renovada como remendo do texto que o cliente já tem
//
// `STATE_SIGNATURE` leva o estado inteiro a cada renovação. Com `stateSignature.renewAsPatch`, quem
// aceita recebe uma vez o texto assinado sem compressão e, dali em diante, só o que mudou nele. O
// cliente remonta um `SignedState` comum (`compressed: false`), que qualquer servidor com o mesmo
// segredo abre: retomar não depende de nada do que fica aqui.
//
// O texto é cortado pelo conteúdo (hash rolante), então uma edição só muda os pedaços em volta dela.
// De cada componente ficam o resumo e o fim de cada pedaço do último texto assinado, não o texto.
//
// A assinatura é sempre sobre o texto que este servidor montou do estado. O que o navegador manda só
// escolhe entre receber o remendo ou a mensagem inteira, nunca o que é assinado.

import { createHash } from 'crypto'
import type { SignedState } from './StateSignature'

/** `[início, tamanho]` a copiar do texto que o cliente tem, ou texto novo. Em unidades UTF-16. */
export type PatchOp = [start: number, length: number] | string

export interface SignaturePatch extends Pick<SignedState, 'timestamp' | 'version' | 'nonce' | 'signature'> {
  /** Assinatura do texto em que as operações se aplicam. */
  base: string
  ops: PatchOp[]
  /** Tamanho do texto final. */
  len: number
}

/** `payload` de `STATE_SIGNATURE`. */
export type SignatureRenewal =
  | {
      signedState: SignedState
      /** O mesmo estado sem compressão: é sobre ele que virão os remendos. */
      plain?: Pick<SignedState, 'data' | 'signature'>
      /** O servidor pode passar a mandar remendos a quem responder `SIGNATURE_PATCHES`. */
      patches?: true
    }
  | { patch: SignaturePatch }

/** Até aqui o estado inteiro já é pequeno: vai como sempre. */
const MIN_CHARS = 1024
const MIN_CHUNK = 32
const MAX_CHUNK = 1024
/** Um corte a cada 128 caracteres, em média, depois do mínimo. */
const CUT_BITS = 7
const DIGEST_BYTES = 16
/** O que envolve as operações na mensagem, fora os campos que a inteira também tem. */
const PATCH_OVERHEAD = 100
/** Um número fixo por byte, para o hash rolante. */
const GEAR = Uint32Array.from({ length: 256 }, (_, i) => createHash('sha256').update(`${i}`).digest().readUInt32LE(0))

interface TextIndex {
  digests: Buffer
  /** Fim de cada pedaço. */
  ends: Uint32Array
}

interface Base {
  index: TextIndex
  signature: string
  /** O cliente tem o texto sem compressão. */
  plain: boolean
  /** Quanto os remendos já teriam poupado: paga a ida do texto sem compressão. */
  saved: number
  /** Tamanho da última mensagem inteira. */
  whole: number
  at: number
  owner: unknown
}

export interface SignedPatchesLimits {
  /** Texto assinado, já escapado em JSON. Ele volta numa mensagem só quando o cliente retoma. */
  maxTextBytes: number
  /** Resumos guardados por pessoa (ou por conexão, sem login). */
  maxBytesPerOwner: number
}

export const SIGNED_PATCHES_LIMITS: SignedPatchesLimits = {
  maxTextBytes: 512 * 1024,
  maxBytesPerOwner: 128 * 1024,
}

export class SignedPatches {
  private readonly bases = new Map<string, Base>()
  private readonly used = new Map<unknown, number>()

  constructor(
    private readonly limits: SignedPatchesLimits = SIGNED_PATCHES_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * O que enviar para `signed`, o estado novo sem compressão. `compress` dá a mensagem de sempre.
   *
   * O texto sem compressão custa mais do que o comprimido, então só vai quando os remendos já teriam
   * poupado o tamanho dele: um estado que muda inteiro a cada vez nunca paga por isso.
   */
  renew(id: string, owner: unknown, signed: SignedState, compress: () => SignedState): SignatureRenewal {
    const previous = this.bases.get(id)
    this.forget(id)
    const text = signed.data
    if (text.length <= MIN_CHARS) return { signedState: compress() }
    const textBytes = jsonBytes(text)
    if (textBytes > this.limits.maxTextBytes) return { signedState: compress() }
    const index = indexText(text)
    const used = (this.used.get(owner) ?? 0) + sizeOf(index)
    if (used > this.limits.maxBytesPerOwner) return { signedState: compress() }

    const { signature, timestamp, version, nonce } = signed
    const ops = previous && diff(previous.index, index, text)
    const patchBytes = ops ? jsonBytes(ops) + PATCH_OVERHEAD : Number.POSITIVE_INFINITY
    const keep = (base: Pick<Base, 'signature' | 'plain' | 'saved' | 'whole'>) => {
      this.bases.set(id, { ...base, index, owner, at: this.now() })
      this.used.set(owner, used)
    }

    if (ops && previous.plain && patchBytes < previous.whole) {
      keep({ signature, plain: true, saved: 0, whole: previous.whole })
      return { patch: { base: previous.signature, ops, len: text.length, timestamp, version, nonce, signature } }
    }

    const signedState = compress()
    const whole = jsonBytes(signedState.data)
    // Não comprimiu: a mensagem de sempre já leva o texto.
    if (!signedState.compressed) {
      keep({ signature: signedState.signature, plain: true, saved: 0, whole })
      return { signedState }
    }
    const saved = patchBytes < whole ? (previous?.saved ?? 0) + whole - patchBytes : 0
    if (saved < textBytes) {
      keep({ signature: signedState.signature, plain: false, saved, whole })
      return { signedState }
    }
    keep({ signature, plain: true, saved: 0, whole })
    return { signedState, plain: { data: text, signature } }
  }

  /** O que o cliente tem deixou de ser o último texto assinado aqui, ou o componente saiu. */
  forget(id: string): void {
    const base = this.bases.get(id)
    if (!base) return
    this.bases.delete(id)
    const left = (this.used.get(base.owner) ?? 0) - sizeOf(base.index)
    if (left > 0) this.used.set(base.owner, left)
    else this.used.delete(base.owner)
  }

  /** Esquece o que não muda há `idleMs`: a próxima renovação vai inteira. */
  sweep(idleMs: number): void {
    const now = this.now()
    for (const [id, base] of this.bases) if (now - base.at >= idleMs) this.forget(id)
  }

  /** O que está guardado agora. */
  get usage(): { components: number; bytes: number } {
    let bytes = 0
    for (const used of this.used.values()) bytes += used
    return { components: this.bases.size, bytes }
  }
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const sizeOf = ({ digests, ends }: TextIndex) => digests.byteLength + ends.byteLength

function indexText(text: string): TextIndex {
  const ends = Uint32Array.from(cut(text))
  const digests = Buffer.allocUnsafeSlow(ends.length * DIGEST_BYTES)
  let start = 0
  ends.forEach((end, i) => {
    createHash('sha256')
      .update(text.slice(start, end))
      .digest()
      .copy(digests, i * DIGEST_BYTES, 0, DIGEST_BYTES)
    start = end
  })
  return { digests, ends }
}

/** Fim de cada pedaço de `text`. */
function cut(text: string): number[] {
  const ends: number[] = []
  let start = 0
  let hash = 0
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    hash = ((hash << 1) + GEAR[(unit ^ (unit >> 8)) & 255]!) >>> 0
    const size = i + 1 - start
    if (size < MIN_CHUNK || (hash >>> (32 - CUT_BITS) !== 0 && size < MAX_CHUNK)) continue
    // Nunca no meio de um emoji: em UTF-8 toda metade solta vira o mesmo caractere, e dois emojis
    // diferentes teriam o mesmo resumo.
    if (unit >= 0xd800 && unit < 0xdc00) continue
    ends.push(i + 1)
    start = i + 1
    hash = 0
  }
  if (start < text.length) ends.push(text.length)
  return ends
}

function diff(old: TextIndex, now: TextIndex, text: string): PatchOp[] {
  const digestAt = ({ digests }: TextIndex, i: number) =>
    digests.toString('latin1', i * DIGEST_BYTES, (i + 1) * DIGEST_BYTES)
  const places = new Map<string, number>()
  for (let i = 0; i < old.ends.length; i++) places.set(digestAt(old, i), i)

  const ops: PatchOp[] = []
  let start = 0
  /** Pedaço do texto antigo logo depois do último copiado: num texto repetitivo, seguir dali junta as cópias. */
  let next = -1
  now.ends.forEach((end, i) => {
    const digest = digestAt(now, i)
    const place = next >= 0 && next < old.ends.length && digestAt(old, next) === digest ? next : places.get(digest)
    const last = ops[ops.length - 1]
    if (place === undefined) {
      const added = text.slice(start, end)
      if (typeof last === 'string') ops[ops.length - 1] = last + added
      else ops.push(added)
      next = -1
    } else {
      const from = place > 0 ? old.ends[place - 1]! : 0
      if (Array.isArray(last) && last[0] + last[1] === from) last[1] += end - start
      else ops.push([from, end - start])
      next = place + 1
    }
    start = end
  })
  return ops
}
