// A private link and its access code travel separately. The code pins the exact compressed batch as well as
// carrying the random key. Even someone who can add signatures can't change the batch under that same code.
import { bytesToHex, concatBytes, hexToBytes, keccak256, toHex, type Hex } from 'viem'
import { base64url, MAX_LINK, unbase64url } from './safe'
import { MAX_SIG_PART } from './sharing'

export const PRIVATE = 'private/'
const CODE = 'ss1-', IV = 12, TAG = 16, MAX_SEALED = MAX_LINK + MAX_SIG_PART + 64
/** The encrypted envelope includes the IV, tag, 4-byte batch length and batch itself before the signatures. */
export const privateProofBudget = (chars: number, encoded: string) =>
  Math.floor((chars - PRIVATE.length) * 3 / 4) - IV - TAG - 4 - Math.floor(encoded.length * 3 / 4)
const failure = 'The access code does not match, or this private link was changed or cut short.'

export type Access = {
  code: string
  key: CryptoKey
  commitment: Hex
  // Opaque local namespace. No keys, batch contents, signer addresses or transaction hashes in storage names.
  storage: string
}

async function access(bytes: Uint8Array<ArrayBuffer>): Promise<Access> {
  if (bytes.length !== 64) throw new Error(failure)
  if (!crypto.subtle) throw new Error('Private links require HTTPS or localhost.')
  const key = await crypto.subtle.importKey('raw', bytes.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt'])
  return { code: CODE + base64url(bytes), key, commitment: bytesToHex(bytes.subarray(32)), storage: `safesync:private:${keccak256(bytes)}:` }
}

/** The code is shared only through an explicit copy action. Never append it to a URL or save it in storage. */
export function createAccess(encoded: string): Promise<Access> {
  const bytes = crypto.getRandomValues(new Uint8Array(64))
  bytes.set(hexToBytes(keccak256(unbase64url(encoded, MAX_LINK))), 32)
  return access(bytes)
}

export async function readAccess(input: string): Promise<Access> {
  const code = input.trim()
  if (code.length !== CODE.length + 86 || !code.startsWith(CODE)) throw new Error('Paste the full access code from the proposer.')
  let bytes
  try { bytes = unbase64url(code.slice(CODE.length), 86) } catch { throw new Error(failure) }
  return access(bytes)
}

// Each encryption, including every update of the same link, gets a fresh 96-bit IV. The batch commitment,
// protocol version and purpose are authenticated. A local proof cannot be read as a link or vice versa.
type Cipher = Pick<Access, 'key' | 'commitment'>
type Purpose = 'link' | 'proof' | 'room-batch' | 'room-proof'
function params(lock: Cipher, purpose: Purpose, iv: Uint8Array<ArrayBuffer>) {
  const additionalData = new TextEncoder().encode(`Safe Sync v1/${purpose}/${lock.commitment}`)
  return { name: 'AES-GCM', iv, additionalData, tagLength: TAG * 8 }
}
async function seal(lock: Cipher, purpose: Purpose, data: Uint8Array<ArrayBuffer>) {
  const iv = crypto.getRandomValues(new Uint8Array(IV))
  const ciphertext = await crypto.subtle.encrypt(params(lock, purpose, iv), lock.key, data)
  return base64url(concatBytes([iv, new Uint8Array(ciphertext)]))
}
async function open(lock: Cipher, purpose: Purpose, sealed: string) {
  const bytes = unbase64url(sealed, purpose === 'link' ? MAX_SEALED : purpose === 'room-batch' ? MAX_LINK + 38 : 136)
  if (bytes.length <= IV + TAG) throw new Error(failure)
  return new Uint8Array(await crypto.subtle.decrypt(params(lock, purpose, bytes.subarray(0, IV)), lock.key, bytes.subarray(IV)))
}

/** One authenticated envelope, including the count and contents of all signatures. Keep the compact binary forms. */
export async function sealLink(lock: Access, encoded: string, sigs?: string): Promise<string> {
  const batch = unbase64url(encoded, MAX_LINK), proofs = sigs ? unbase64url(sigs, MAX_SIG_PART) : new Uint8Array()
  if (keccak256(batch) !== lock.commitment) throw new Error('The batch changed. Create a new access code.')
  const bytes = new Uint8Array(4 + batch.length + proofs.length)
  new DataView(bytes.buffer).setUint32(0, batch.length)
  bytes.set(batch, 4); bytes.set(proofs, 4 + batch.length)
  return PRIVATE + await seal(lock, 'link', bytes)
}

export async function openLink(lock: Access, fragment: string): Promise<{ batch: string; sigs?: string }> {
  try {
    if (!fragment.startsWith(PRIVATE)) throw new Error(failure)
    const bytes = await open(lock, 'link', fragment.slice(PRIVATE.length))
    const end = 4 + new DataView(bytes.buffer).getUint32(0)
    const batch = bytes.subarray(4, end)
    if (end > bytes.length || !batch.length || keccak256(batch) !== lock.commitment) throw new Error(failure)
    return { batch: base64url(batch), ...(bytes.length === end ? {} : { sigs: base64url(bytes.subarray(end)) }) }
  } catch { throw new Error(failure) }
}

/** One encrypted signature per row and owner. On read the normal signature and current-owner checks still apply. */
export function proofSlot(lock: Access, row: number, owner: string): string {
  return lock.storage + keccak256(toHex(`proof:${lock.code}:${row}:${owner.toLowerCase()}`))
}
export function sealProof(lock: Access | RoomLock, row: number, sig: Hex) {
  const bytes = new Uint8Array(67)
  new DataView(bytes.buffer).setUint16(0, row)
  bytes.set(hexToBytes(sig), 2)
  return seal(lock, 'roomId' in lock ? 'room-proof' : 'proof', bytes)
}
export async function openProof(lock: Access | RoomLock, value: string): Promise<[number, Hex]> {
  const bytes = await open(lock, 'roomId' in lock ? 'room-proof' : 'proof', value)
  if (bytes.length !== 67) throw new Error('Invalid stored signature')
  return [new DataView(bytes.buffer).getUint16(0), bytesToHex(bytes.subarray(2))]
}

// The link carries only the random secret. The relay sees the independently derived ID.
// Bind the immutable batch to its room, then bind each proof to the exact compressed batch.
export type RoomLock = Cipher & { roomId: string }

export async function roomKeys(secret: string): Promise<RoomLock> {
  if (!/^[A-Za-z0-9_-]{21}[AQgw]$/.test(secret)) throw new Error('This link is incomplete. Ask for it again.')
  if (!crypto.subtle) throw new Error('Rooms require HTTPS or localhost.')
  const input = await crypto.subtle.importKey('raw', unbase64url(secret, 22), 'HKDF', false, ['deriveBits', 'deriveKey'])
  const params = (label: string) => ({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(),
    info: new TextEncoder().encode('Safe Sync room v1/' + label),
  })
  const id = new Uint8Array(await crypto.subtle.deriveBits(params('id'), input, 256))
  const key = await crypto.subtle.deriveKey(params('key'), input, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  return { key, roomId: base64url(id), commitment: bytesToHex(id) }
}

export function sealRoomBatch(keys: RoomLock, encoded: string) {
  return seal(keys, 'room-batch', unbase64url(encoded, MAX_LINK))
}

export async function openRoomBatch(keys: RoomLock, sealed: string) {
  try {
    const bytes = await open(keys, 'room-batch', sealed)
    return { batch: base64url(bytes), lock: { ...keys, commitment: keccak256(bytes) } }
  } catch { throw new Error('Room does not match this link.') }
}
