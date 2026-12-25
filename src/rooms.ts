// The app can run locally. Only opaque identifiers and sealed records go to the relay.
import { keccak256, toHex, type Hex } from 'viem'
import { base64url, MAX_LINK } from './safe'
import { MAX_SIGS } from './sharing'
import { openProof, openRoomBatch, roomKeys, sealProof, sealRoomBatch, type RoomLock } from './private'

export const ROOM = 'r/'
export const roomUrl = (secret: string) => 'https://safe-sync.wavey.info/#' + ROOM + secret
const RELAY = 'https://safe-sync-rooms.wavey.info/api/rooms/'
export type RoomProof = [number, Hex]
export class ClosedRoom extends Error {}

async function request(action: 'create' | 'open' | 'read' | 'add', body: object) {
  const response = await fetch(RELAY + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000),
  })
  if (response.status === 404) throw new ClosedRoom('Room expired or missing.')
  if (response.status === 409) throw new ClosedRoom(action === 'create' ? 'Create a new room.' : 'Room full.')
  if (response.status === 429) throw new Error('Too many requests. Try again shortly.')
  if (response.status === 403) throw new Error('Daily room limit reached. Share the signing link instead.')
  if (response.status === 413) throw new Error('Batch too large for a room.')
  if (!response.ok || !response.body) throw new Error('Room request failed.')
  // Bound the response before parsing, including when there is no Content-Length.
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let left = action === 'open' ? MAX_LINK + 256 : action === 'read' ? MAX_SIGS * 132 + 256 : 512
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if ((left -= value.length) < 0) { void reader.cancel(); throw new Error('Room response too large.') }
    text += decoder.decode(value, { stream: true })
  }
  return JSON.parse(text + decoder.decode())
}

export async function createRoom(encoded: string) {
  const secret = base64url(crypto.getRandomValues(new Uint8Array(16)))
  const keys = await roomKeys(secret)
  await request('create', { id: keys.roomId, batch: await sealRoomBatch(keys, encoded) })
  return secret
}

export async function openRoom(secret: string) {
  const keys = await roomKeys(secret)
  const { batch, expires } = await request('open', { id: keys.roomId })
  if (typeof batch !== 'string' || !Number.isSafeInteger(expires)) throw new Error('Invalid room response.')
  const opened = await openRoomBatch(keys, batch)
  return { batch: opened.batch, session: new RoomSession(secret, opened.lock, expires) }
}

// Only this browser's own signatures go into the outbox. Persist the exact ciphertext
// before uploading. Separate keys let two tabs sign concurrently without clobbering each other.
export class RoomSession {
  readonly pending = new Set<string>()
  readonly sending = new Set<string>()
  private readonly prefix: string
  private revision = 0
  timer?: number
  reading = false
  synced = false
  shared = false
  closed = false
  unsaved = false
  sealFailed = false
  error?: string
  uploadError?: string

  constructor(readonly secret: string, private lock: RoomLock, readonly expires: number) {
    this.prefix = 'safesync:room:' + keccak256(toHex(lock.roomId)) + ':'
  }

  private slot(record: string) { return this.prefix + keccak256(toHex(record)) }

  async enqueue(row: number, sig: Hex) {
    const record = await sealProof(this.lock, row, sig)
    this.pending.add(record)
    try { localStorage.setItem(this.slot(record), record) } catch { this.unsaved = true }
    return record
  }

  private async decode(record: unknown) {
    if (typeof record !== 'string' || record.length !== 127) return
    return openProof(this.lock, record).catch(() => undefined)
  }

  async restore(): Promise<RoomProof[]> {
    const proofs: RoomProof[] = []
    try {
      const slots = Object.keys(localStorage).filter(k => k.startsWith(this.prefix)).slice(0, MAX_SIGS)
      for (const key of slots) {
        const record = localStorage.getItem(key)
        if (!record || record.length !== 127 || key !== this.slot(record)) continue
        const proof = await this.decode(record)
        if (!proof) continue
        this.pending.add(record)
        proofs.push(proof)
      }
    } catch { this.unsaved = true }
    return proofs
  }

  async send(record: string) {
    if (this.closed || !this.pending.has(record) || this.sending.has(record)) return
    this.sending.add(record)
    try {
      await request('add', { id: this.lock.roomId, record })
      return true
    } catch (e) {
      this.uploadError = e instanceof Error ? e.message : 'Upload failed.'
      if (e instanceof ClosedRoom) this.closed = true
      return false
    } finally { this.sending.delete(record) }
  }

  async read(): Promise<RoomProof[]> {
    const { records } = await request('read', { id: this.lock.roomId, since: this.revision })
    if (!Array.isArray(records) || records.length + this.revision > MAX_SIGS) throw new Error('Invalid room update.')
    const proofs: RoomProof[] = []
    for (const record of records) {
      const proof = await this.decode(record)
      if (!proof) continue
      proofs.push(proof)
      // A successful POST alone cannot confirm delivery. Only an exact echo clears an outbox entry.
      if (this.pending.delete(record)) {
        try { localStorage.removeItem(this.slot(record)) } catch { this.unsaved = true }
        this.shared = true
      }
    }
    if (!this.pending.size) this.uploadError = undefined
    // Bad records still occupy positions in the append-only log.
    this.revision += records.length
    return proofs
  }
}
