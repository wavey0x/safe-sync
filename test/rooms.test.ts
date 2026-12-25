import { expect, mock, test } from 'bun:test'
import { hkdfSync } from 'node:crypto'
import { base64url, unbase64url } from '../src/safe'
import { roomUrl } from '../src/rooms'
import { openProof, openRoomBatch, roomKeys, sealProof, sealRoomBatch } from '../src/private'

const secret = base64url(new Uint8Array(16))
const batch = base64url(new Uint8Array(50).fill(42))
const sig = `0x${'11'.repeat(64)}1b` as const

test('canonical room links keep the secret in 22 characters and derive an independent relay ID', async () => {
  expect(roomUrl(secret)).toBe('https://safe-sync.wavey.info/#r/' + secret)
  expect(roomUrl(secret)).toHaveLength(54)
  const keys = await roomKeys(secret)
  const id = hkdfSync('sha256', unbase64url(secret, 22), '', 'Safe Sync room v1/id', 32)
  expect(keys.roomId).toBe(base64url(new Uint8Array(id)))
  expect(keys.key.extractable).toBe(false)
  for (const bad of [secret + 'A', secret.slice(1), secret.slice(0, -1) + 'B', '../foo']) {
    await expect(roomKeys(bad)).rejects.toThrow('incomplete')
  }
})

test('room, purpose and exact compressed batch bind each fixed-size signature', async () => {
  const keys = await roomKeys(secret), sealed = await sealRoomBatch(keys, batch)
  const other = await roomKeys(base64url(new Uint8Array(16).fill(1)))
  const opened = await openRoomBatch(await roomKeys(secret), sealed)
  expect(opened.batch).toBe(batch)
  const proof = await sealProof(opened.lock, 2, sig)
  expect(proof).toHaveLength(127)
  expect(await sealProof(opened.lock, 2, sig)).not.toBe(proof)
  expect(await openProof(opened.lock, proof)).toEqual([2, sig])
  const changed = await openRoomBatch(keys, await sealRoomBatch(keys, base64url(new Uint8Array(50))))
  await expect(openProof(changed.lock, proof)).rejects.toThrow()
  await expect(openProof(opened.lock, sealed)).rejects.toThrow()
  await expect(openRoomBatch(other, sealed)).rejects.toThrow()
  for (const invalid of [proof, '', sealed.slice(1), (sealed[0] === 'A' ? 'B' : 'A') + sealed.slice(1)]) {
    await expect(openRoomBatch(keys, invalid)).rejects.toThrow('does not match')
  }
})

test('one network creates 50 rooms a day, counted across its IPv6 /64, and joining stays open', async () => {
  mock.module('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: any) {} } }))
  // @ts-expect-error The Worker is plain JavaScript.
  const worker = await import('../worker/index.js')
  let alarms = 0
  const stored = () => {
    const data = new Map<string, unknown>()
    return { kv: { get: (k: string) => data.get(k), put: (k: string, v: unknown) => data.set(k, v) }, setAlarm: async () => { alarms++ }, deleteAll: async () => data.clear() }
  }
  const objects = (make: (ctx: any) => any) => {
    const all = new Map<string, any>()
    return { all, getByName: (name: string) => all.get(name) ?? all.set(name, make({ storage: stored() })).get(name) }
  }
  const allow = { limit: async () => ({ success: true }) }
  const quotas = objects(ctx => new worker.Quota(ctx, {})), rooms = objects(ctx => new worker.Room(ctx, {}))
  const env = { CREATE_LIMIT: allow, REQUEST_LIMIT: allow, QUOTA: quotas, ROOMS: rooms }
  const sealed = await sealRoomBatch(await roomKeys(secret), batch)
  const newId = () => base64url(crypto.getRandomValues(new Uint8Array(32)))
  const call = async (action: string, ip: string, id: string) => {
    const body = JSON.stringify({ id, batch: sealed })
    return (await worker.default.fetch(new Request('https://relay.test/api/rooms/' + action, {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length), 'CF-Connecting-IP': ip },
    }), env)).status
  }
  const kept = newId()
  expect(await call('create', '2001:db8::1', kept)).toBe(200)
  for (let i = 1; i < 50; i++) expect(await call('create', '2001:db8::' + (i + 1).toString(16), newId())).toBe(200)
  expect(alarms).toBe(51) // one for each room, one for the day
  const refused = newId()
  expect(await call('create', '2001:db8::ffff', refused)).toBe(403)
  expect(rooms.all.get(refused)?.ctx.storage.kv.get('batch')).toBeUndefined()
  expect(await call('open', '2001:db8::1', kept)).toBe(200)
  for (const ip of ['203.0.113.7', '2001:db8:1:2:3:4:5:6', '2001:db8:1:2::']) expect(await call('create', ip, newId())).toBe(200)
  expect([...quotas.all.keys()]).toEqual(['2001:db8:0:0', '203.0.113.7', '2001:db8:1:2'])
  await quotas.all.get('2001:db8:0:0').alarm()
  expect(await call('create', '2001:db8::1', newId())).toBe(200)
})

// Use a local Workerd instance to exercise storage, rate limit bindings and RPC serialization.
const port = process.env.ROOMS_PORT
test.skipIf(!port)('storage only: immutable batch, CORS, fixed-size records, exact retries and incremental reads', async () => {
  const url = 'http://127.0.0.1:' + port + '/api/rooms/'
  const keys = await roomKeys(base64url(crypto.getRandomValues(new Uint8Array(16))))
  const id = keys.roomId, sealed = await sealRoomBatch(keys, batch)
  const api = (action: string, body = {}) => fetch(url + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...body }),
  })
  const preflight = await fetch(url + 'create', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173' } })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
  expect((await api('open')).status).toBe(404)
  expect((await api('create', { id: secret, batch: sealed })).status).toBe(400)
  expect((await api('create', { batch: sealed })).status).toBe(200)
  expect((await api('create', { batch: await sealRoomBatch(keys, batch) })).status).toBe(409)
  const res = await api('open')
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('access-control-allow-origin')).toBe('*')
  const data = await res.json()
  expect(data.batch).toBe(sealed)
  expect(data.expires - Date.now()).toBeCloseTo(7 * 86400000, -4)
  const add = (record: string) => api('add', { record })
  const read = async (since: number) => (await (await api('read', { since })).json()).records
  const { lock } = await openRoomBatch(keys, sealed)
  const a = await sealProof(lock, 0, sig), b = await sealProof(lock, 1, sig)
  expect((await add(a.slice(1))).status).toBe(400)
  expect((await add(a.slice(0, -1) + 'B')).status).toBe(400)
  expect((await add(sig)).status).toBe(400)
  expect(await read(0)).toEqual([])
  for (const r of await Promise.all([add(a), add(b), add(a)])) expect(r.status).toBe(200)
  expect((await read(0)).sort()).toEqual([a, b].sort())
  expect((await add('A'.repeat(127))).status).toBe(200)
  expect(await read(2)).toEqual(['A'.repeat(127)])
  expect(await read(3)).toEqual([])
  expect((await api('read', { since: -1 })).status).toBe(400)
})
