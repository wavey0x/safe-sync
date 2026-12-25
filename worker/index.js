import { DurableObject } from 'cloudflare:workers'

const DAY = 24 * 60 * 60 * 1000
const WEEK = 7 * DAY
const DAILY_ROOMS = 50
const MAX_RECORDS = 2000
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
}
const reply = (body, status = 200) => Response.json(body, { status, headers })

// Only opaque, canonical base64url fields cross the storage boundary.
function encoded(value, min, max) {
  if (typeof value !== 'string' || value.length < min || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) return false
  // Unused bits in the last character must be zero.
  switch (value.length % 4) {
    case 0: return true
    case 2: return /[AQgw]$/.test(value)
    case 3: return /[AEIMQUYcgkosw048]$/.test(value)
    default: return false
  }
}

// An IPv6 customer usually holds a whole /64, so its addresses count together.
function network(ip) {
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.split('::').map(part => part.split(':'))
  return [...head, ...Array(tail ? 8 - head.length - tail.length : 0).fill('0'), ...(tail ?? [])].slice(0, 4).join(':')
}

// Rooms one network has created since its first within a day. Stores the count, not the address.
export class Quota extends DurableObject {
  async take() {
    const kv = this.ctx.storage.kv, used = kv.get('used') ?? 0
    if (used >= DAILY_ROOMS) return false
    kv.put('used', used + 1)
    if (!used) await this.ctx.storage.setAlarm(Date.now() + DAY)
    return true
  }

  async alarm() {
    await this.ctx.storage.deleteAll()
  }
}

export class Room extends DurableObject {
  async create(batch) {
    const kv = this.ctx.storage.kv
    if (kv.get('expires')) return reply({}, 409)
    const expires = Date.now() + WEEK
    kv.put('expires', expires)
    kv.put('batch', batch)
    kv.put('revision', 0)
    await this.ctx.storage.setAlarm(expires)
    return reply({ expires })
  }

  async alarm() {
    await this.ctx.storage.deleteAll()
  }

  access(action, value) {
    const kv = this.ctx.storage.kv
    const expires = kv.get('expires')
    if (!(expires > Date.now())) return reply({}, 404)
    if (action === 'open') return reply({ batch: kv.get('batch'), expires })
    const end = kv.get('revision')
    if (action === 'read') {
      if (!Number.isInteger(value) || value < 0 || value > end) return reply({}, 400)
      const records = []
      for (let i = value; i < end; i++) records.push(kv.get('record:' + i))
      return reply({ records })
    }
    // Synchronous check and append. A retry after a lost response is free even in a full room.
    const slot = 'seen:' + value
    if (!kv.get(slot)) {
      if (end >= MAX_RECORDS) return reply({}, 409)
      kv.put(slot, true)
      kv.put('record:' + end, value)
      kv.put('revision', end + 1)
    }
    return reply({})
  }
}

export default {
  async fetch(req, env) {
    const action = /^\/api\/rooms\/(create|open|read|add)$/.exec(new URL(req.url).pathname)?.[1]
    if (!action) return reply({}, 404)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })
    if (req.method !== 'POST' || req.headers.get('Content-Type') !== 'application/json') return reply({}, 400)
    const create = action === 'create'
    const length = Number(req.headers.get('Content-Length'))
    if (!length || length > (create ? 1050000 : 512)) return reply({}, 413)
    const limiter = create ? env.CREATE_LIMIT : env.REQUEST_LIMIT, ip = req.headers.get('CF-Connecting-IP') || 'local'
    if (!(await limiter.limit({ key: ip })).success) return reply({}, 429)
    const body = await req.json().catch(() => null)
    if (!encoded(body?.id, 43, 43)) return reply({}, 400)
    // A batch has up to 2^20 base64url characters plus the IV and tag.
    if (create && !encoded(body.batch, 39, 1048614)) return reply({}, 400)
    // 12-byte IV + 2-byte row + 65-byte signature + 16-byte tag.
    if (action === 'add' && !encoded(body.record, 127, 127)) return reply({}, 400)
    const room = env.ROOMS.getByName(body.id)
    if (create) {
      // 403 tells the app that waiting a minute won't help, unlike 429.
      if (!(await env.QUOTA.getByName(network(ip)).take())) return reply({}, 403)
      return room.create(body.batch)
    }
    return room.access(action, action === 'read' ? body.since : body.record)
  },
}
