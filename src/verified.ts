// What an external contract's call does, from the contract's verified ABI on Sourcify, looked up from this browser: no
// backend, no key, no list of contracts kept here. A request names a chain, a contract address and the fields wanted, and
// nothing else: never calldata, arguments, a Safe transaction hash, a signature or this page's address. A lookup never
// changes what is signed; a call it can't explain exactly stays shown as its selector and bytes.
import { decodeAbiParameters, encodeAbiParameters, getAddress, isAddress, toFunctionSelector, type AbiFunction, type AbiParameter, type Address, type Hex } from 'viem'
import { readSafeProxy, UnsafeTransaction, type SafeProxy } from './safe'

export const SOURCIFY = 'https://sourcify.dev/server'
/** Sourcify's own page for a verified contract: its files, compiler settings and match. */
export const repoLink = (chainId: number, address: string) => `https://repo.sourcify.dev/${chainId}/${getAddress(address)}`

/** How requests go out, and the clock: replaced in tests. */
export const net = { readSafeProxy, fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init), timeoutMs: 15_000, now: () => Date.now(), wait: (ms: number) => new Promise<void>(r => setTimeout(r, ms)) }
/** The page redraws when an answer arrives and can withdraw consent while a lookup is queued. */
export const events = { changed: () => {}, active: () => true }

const MAX_ABI_BYTES = 4 << 20, MAX_SOURCE_BYTES = 16 << 20, MAX_ITEMS = 5000, PARALLEL = 4
const OK_TTL = 7 * 86_400_000, MISSING_TTL = 10 * 60_000, ROUTE_TTL = 10 * 60_000, MAX_RETRY_WAIT = 60_000, BUSY_RETRIES = 2

/** How Sourcify matched a contract's deployed code to its source: 'exact_match' includes the metadata hash, 'match' doesn't. */
export type Match = 'match' | 'exact_match'
/** A contract Sourcify verified at this address on this chain (`at`: when it was read from Sourcify). */
export type Contract = { chainId: number; address: Address; name: string; match: Match; at: number }
type Record = Contract & { fns: AbiFunction[] }
// The ABI always comes from Sourcify. A Safe resolved from its runtime and storage has no Sourcify match of its own.
type Implementation = Contract & { asOf: number }
type Onchain = Pick<SafeProxy, 'runtimeHash' | 'blockNumber'>
export type Origin = { called: Contract; impl?: Implementation; onchain?: never }
  | { called: { chainId: number; address: Address; name: 'SafeProxy'; match?: never }; impl: Implementation; onchain: Onchain }
/** Why an external call isn't decoded: not looked up (yet), being looked up, the lookup failed, or it can't be. */
export type Look = { state: 'idle' | 'deferred' | 'loading' | 'error' | 'final'; why: string; offer?: boolean }
export type Explained = { fn: AbiFunction; args: readonly unknown[]; from: Origin } | Look

type Entry<T> = { state: 'loading'; pending?: Promise<void> } | { state: 'ok'; v: T }
  | { state: 'missing'; why: string; at: number; absent?: boolean } | { state: 'error'; why: string; temporary: boolean }
type Route = { impls: { address: Address; name: string }[]; at: number; review: number; onchain?: Onchain }
let review = 0
/** An implementation can change between reviews even if both verified ABI records are still useful. */
export function beginReview() {
  review++
  for (const k of routes.keys()) if (k.startsWith('safe ')) routes.delete(k)
  // Don't loop on redraws. A new review can try an exhausted temporary failure again.
  for (const entries of [abis, routes]) for (const [k, e] of entries) if (e.state === 'error' && e.temporary) entries.delete(k)
}
const currentRoute = (r: Route) => r.review === review && net.now() - r.at < ROUTE_TTL
const abis = new Map<string, Entry<Record>>(), routes = new Map<string, Entry<Route>>()
const keyOf = (chainId: number, a: string) => `${chainId}:${a.toLowerCase()}`
const safeKey = (k: string) => `safe ${k}`
/** A row refresh invalidates the Safe's storage snapshot, including one still being read. */
export function refreshSafe(chainId: number, safe: Address) { routes.delete(safeKey(keyOf(chainId, safe))) }
/** Forgets everything looked up (tests). */
export function reset() { abis.clear(); routes.clear(); checked.clear(); sources.clear(); flights.clear(); busyUntil = 0 }

// ---- requests

let active = 0
const waiting: (() => void)[] = []
/** At most PARALLEL requests at once: a batch of many contracts queues instead of flooding Sourcify. */
async function slot<T>(f: () => Promise<T>): Promise<T> {
  if (active < PARALLEL) active++
  else await new Promise<void>(r => waiting.push(r)) // the slot is handed over, never counted twice
  try { return await f() } finally { const next = waiting.shift(); if (next) next(); else active-- }
}

class Failed extends Error { constructor(m: string, readonly retryAfter?: number) { super(m) } }
class Temporary extends Failed {}
const superseded = Symbol()
const ambiguous404 = Symbol()
let busyUntil = 0
const retryAfter = (h: string | null) => {
  const s = h && /^\d+$/.test(h.trim()) ? Number(h) * 1000 : h ? Date.parse(h) - net.now() : NaN
  return Math.max(Number.isFinite(s) ? s : 5000, 1000)
}
async function body(res: Response, max: number): Promise<any> {
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new Failed('Its answer is too large')
  if (!res.body) { const t = await res.text(); if (t.length > max) throw new Failed('Its answer is too large'); return JSON.parse(t) }
  const reader = res.body.getReader(), decoder = new TextDecoder()
  let text = ''
  for (let n = 0; ;) {
    const { done, value } = await reader.read()
    if (done) break
    if ((n += value.length) > max) { await reader.cancel().catch(() => {}); throw new Failed('Its answer is too large') }
    text += decoder.decode(value, { stream: true })
  }
  return JSON.parse(text + decoder.decode())
}
const sameContract = (j: any, chainId: number, address: Address) =>
  !!j && (j.chainId === chainId || j.chainId === String(chainId)) && typeof j.address === 'string' && j.address.toLowerCase() === address.toLowerCase()
// A 404 is still a miss, but a malformed or contradictory record cannot authorize additional RPC reads.
async function absentRecord(res: Response, chainId: number, address: Address) {
  if (!res.body || res.headers.get('content-length') === '0') return true
  const j = await body(res, 2048).catch(() => null)
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false
  const fields = Object.keys(j).length
  return !fields || (fields === 5 && sameContract(j, chainId, address) && j.match === null && j.runtimeMatch === null && j.creationMatch === null)
}
/**
 * One GET of a contract's record: undefined when Sourcify has none. Only the chain id, the address and the fields go:
 * no cookies, no referrer, nothing of the page. Give a transient lookup failure one retry inside the same
 * shared request, keeping the call pending. Rate limits have their own backoff. Never retry malformed data.
 */
async function get(chainId: number, address: Address, fields: string, max: number, fresh = false): Promise<any | undefined> {
  const url = `${SOURCIFY}/v2/contract/${chainId}/${address}?fields=${fields}`
  const generation = review, lookup = fields !== 'sources'
  const check = () => { if (lookup && (generation !== review || !events.active())) throw superseded }
  let retried = false, busyRetries = 0
  for (;;) {
    try {
      const result = await slot(async () => {
        check()
        const remaining = busyUntil - net.now()
        if (remaining > 0) throw new Failed(`Rate limited. Retry in ${Math.ceil(remaining / 1000)} seconds`, remaining)
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), net.timeoutMs)
        try {
          const res = await net.fetch(url, {
            method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
            cache: fresh || retried || busyRetries ? 'no-cache' : 'default', headers: { accept: 'application/json' }, signal: ctl.signal,
          }).catch(e => { throw new Temporary(ctl.signal.aborted ? 'No answer in time' : `Unreachable (${e?.message ?? e})`) })
          if (res.status === 404) return fields === 'abi,compilation.name' && !await absentRecord(res, chainId, address) ? ambiguous404 : undefined
          if (res.status === 429 || res.status === 503) {
            const delay = retryAfter(res.headers.get('retry-after'))
            busyUntil = Math.max(busyUntil, net.now() + delay)
            throw new Failed(`Busy (${res.status}). Retry in ${Math.ceil(delay / 1000)} seconds`, delay)
          }
          if ([408, 500, 502, 504].includes(res.status)) {
            const after = res.headers.get('retry-after')
            throw new Temporary(`It answered ${res.status}`, after ? retryAfter(after) : undefined)
          }
          if (!res.ok) throw new Failed(`It answered ${res.status}`)
          return await body(res, max).catch(e => {
            if (e instanceof Failed) throw e
            if (ctl.signal.aborted || e instanceof TypeError) throw new Temporary(ctl.signal.aborted ? 'No answer in time' : 'Its answer was interrupted')
            throw new Failed('Its answer is not readable')
          })
        } finally { clearTimeout(timer) }
      })
      check()
      return result
    } catch (e) {
      check()
      if (!(e instanceof Failed)) throw e
      let delay = e.retryAfter
      if (e instanceof Temporary) {
        if (!lookup || retried) throw e
        retried = true
        delay ??= 350
      } else if (++busyRetries > BUSY_RETRIES) throw e
      if (delay === undefined || delay > MAX_RETRY_WAIT) throw e
      await net.wait(delay)
    }
  }
}

// ---- what a record says

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/
/** One ABI parameter, if it is one: a known type, an identifier for a name, tuples a few levels deep. */
function param(p: any, depth: number): AbiParameter | undefined {
  if (!p || typeof p.type !== 'string' || depth > 8 || p.type.length > 200) return
  const name = p.name ?? ''
  if (typeof name !== 'string' || (name && !IDENT.test(name))) return
  const m = p.type.match(/^(tuple|address|bool|string|bytes(\d*)|u?int(\d*))((?:\[\d*\])*)$/)
  if (!m) return
  const [, , bytes, bits, dims] = m
  if ((bytes && !(+bytes >= 1 && +bytes <= 32)) || (bits && !(+bits >= 8 && +bits <= 256 && +bits % 8 === 0))) return
  if ((dims.match(/\d+/g) ?? []).some((n: string) => !(+n >= 1 && +n <= 1024))) return
  if (m[1] !== 'tuple') return { name, type: p.type }
  if (!Array.isArray(p.components) || !p.components.length || p.components.length > 64) return
  const components = p.components.map((c: any) => param(c, depth + 1))
  return components.every(Boolean) ? { name, type: p.type, components } : undefined
}
function fnOf(x: any): AbiFunction | undefined {
  if (x?.type !== 'function' || typeof x.name !== 'string' || !IDENT.test(x.name) || !Array.isArray(x.inputs) || x.inputs.length > 64) return
  const inputs = x.inputs.map((p: any) => param(p, 0))
  if (!inputs.every(Boolean)) return
  return { type: 'function', name: x.name, inputs, outputs: [], stateMutability: ['pure', 'view', 'payable'].includes(x.stateMutability) ? x.stateMutability : 'nonpayable' }
}
/** The record is about exactly this contract on this chain, and Sourcify matched its deployed code. Throws if not. */
function checkRecord(j: any, chainId: number, address: Address): Match {
  if (!sameContract(j, chainId, address)) throw new Failed('Sourcify answered about another contract')
  if (j.runtimeMatch !== 'match' && j.runtimeMatch !== 'exact_match') throw new Unmatched()
  return j.runtimeMatch
}
class Unmatched extends Error { constructor() { super("Sourcify's record doesn't match the code deployed there") } }
function recordOf(j: any, chainId: number, address: Address): Record {
  const match = checkRecord(j, chainId, address)
  if (!Array.isArray(j.abi) || j.abi.length > MAX_ITEMS) throw new Failed('Its ABI is not readable')
  const name = typeof j.compilation?.name === 'string' && IDENT.test(j.compilation.name) ? j.compilation.name : ''
  return { chainId, address: getAddress(address), name, match, at: net.now(), fns: j.abi.map(fnOf).filter(Boolean) as AbiFunction[] }
}
function routeOf(j: any, chainId: number, address: Address): Route {
  checkRecord(j, chainId, address)
  const p = j.proxyResolution
  if (!p || typeof p !== 'object') throw new Failed('Its proxy resolution is not readable')
  const impls = p.isProxy === true && Array.isArray(p.implementations) ? p.implementations.slice(0, 16) : []
  const list = impls.filter((x: any) => typeof x?.address === 'string' && isAddress(x.address, { strict: false }))
    .map((x: any) => ({ address: getAddress(x.address), name: typeof x.name === 'string' && IDENT.test(x.name) ? x.name : '' }))
  if (list.length !== impls.length) throw new Failed('Its proxy resolution is not readable')
  return { impls: list, at: net.now(), review }
}

// ---- this browser's cache: verified ABIs only, apart from the signatures' storage

// IndexedDB, so a large ABI never crowds out what localStorage keeps (signatures). Bounded by count and size; anything
// it can't do (a private window, no IndexedDB) just leaves the cache in memory.
const DB = { name: 'safesync-verified', store: 'abi', sizes: 'sizes', maxEntries: 300, maxBytes: 8 << 20 }
type Size = { k: string; at: number; size: number }
// Only the first upgrade blocked by a legacy tab receives 'blocked'. Later opens queue silently.
// Treat a stalled open or read as a cache miss. The caller still decides whether it can use Sourcify.
async function boundedRead<T>(read: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const miss = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 150) })
  try { return await Promise.race([read, miss]) } finally { clearTimeout(timer) }
}
let db: Promise<IDBDatabase | undefined> | undefined
function open(): Promise<IDBDatabase | undefined> {
  return (db ??= boundedRead(new Promise<IDBDatabase | undefined>(resolve => {
    try {
      const rq = indexedDB.open(DB.name, 2)
      rq.onupgradeneeded = e => {
        const sizes = rq.result.createObjectStore(DB.sizes, { keyPath: 'k' })
        if (!e.oldVersion) { rq.result.createObjectStore(DB.store); return }
        // Index a v1 cache once. Subsequent evictions read only these small records, never every ABI.
        const scan = rq.transaction!.objectStore(DB.store).openCursor()
        scan.onsuccess = () => {
          const x = scan.result
          if (!x) return
          sizes.put({ k: x.key, at: x.value?.r?.at ?? 0, size: x.value?.size ?? 0 })
          x.continue()
        }
      }
      rq.onsuccess = () => {
        const d = rq.result
        d.onversionchange = () => { d.close(); db = undefined }
        // A late success restores caching for subsequent lookups, even after the deadline.
        db = Promise.resolve(d)
        resolve(d)
      }
      rq.onerror = () => resolve(undefined)
      rq.onblocked = () => resolve(undefined)
    } catch { resolve(undefined) }
  })))
}
const ask = <T>(rq: IDBRequest<T>) => new Promise<T>((resolve, reject) => { rq.onsuccess = () => resolve(rq.result); rq.onerror = () => reject(rq.error) })
async function diskGet(k: string, chainId: number, address: Address): Promise<Record | undefined> {
  const d = await open()
  if (!d) return
  const v: any = await boundedRead(ask(d.transaction(DB.store).objectStore(DB.store).get(k)))
  const r = v?.r
  if (!r || r.chainId !== chainId || typeof r.address !== 'string' || r.address.toLowerCase() !== address.toLowerCase() || !Array.isArray(r.fns)) return
  if (!(r.match === 'match' || r.match === 'exact_match') || typeof r.at !== 'number' || net.now() - r.at > OK_TTL || net.now() < r.at) return
  const fns = r.fns.map(fnOf)
  if (!fns.every(Boolean)) return
  return { chainId, address: getAddress(address), name: typeof r.name === 'string' && (!r.name || IDENT.test(r.name)) ? r.name : '', match: r.match, at: r.at, fns }
}
// Results that arrive while the eviction metadata is being read share one read and one transaction.
const writes = new Map<string, { r: Record; size: number }>()
async function diskPut(k: string, r: Record) {
  const d = await open()
  if (!d) return
  const size = JSON.stringify(r).length
  if (size > DB.maxBytes) return
  const writing = writes.size > 0
  writes.set(k, { r, size })
  if (writing) return
  try {
    const tx = d.transaction([DB.store, DB.sizes], 'readwrite')
    const st = tx.objectStore(DB.store), sizes = tx.objectStore(DB.sizes)
    const previous: Size[] = await ask(sizes.getAll())
    const all = previous.filter(x => !writes.has(x.k))
    for (const [k, { r, size }] of writes) {
      const entry = { k, at: r.at, size }
      all.push(entry)
      st.put({ r }, k)
      sizes.put(entry)
    }
    all.sort((a, b) => b.at - a.at) // newest first; the oldest go
    let bytes = 0
    for (const [i, x] of all.entries()) if ((bytes += x.size) > DB.maxBytes || i >= DB.maxEntries) {
      st.delete(x.k)
      sizes.delete(x.k)
    }
  } catch {} finally { writes.clear() }
}

// ---- looking up

const checked = new Set<string>() // looked for in this browser's cache already
const flights = new Map<string, Promise<void>>() // one lookup per contract at a time, however many calls need it
function once(k: string, f: () => Promise<void>): Promise<void> {
  let p = flights.get(k)
  if (!p) flights.set(k, (p = f().finally(() => flights.delete(k))))
  return p
}
const set = <T>(m: Map<string, Entry<T>>, k: string, e: Entry<T>) => { m.set(k, e); events.changed() }
const wrong = (e: unknown) => (e instanceof Error ? e.message : String(e))
function failed<T>(entries: Map<string, Entry<T>>, k: string, e: unknown) {
  if (e === superseded) { entries.delete(k); events.changed(); return }
  set(entries, k, e instanceof Unmatched ? { state: 'missing', why: e.message, at: net.now() }
    : { state: 'error', why: `Sourcify: ${wrong(e)}`, temporary: e instanceof Temporary || e instanceof Failed && e.retryAfter !== undefined })
}
const fresh = (e: Entry<unknown> | undefined) => !!e && (e.state !== 'missing' || net.now() - e.at < MISSING_TTL) && (e.state !== 'ok' || net.now() - (e.v as Contract).at < OK_TTL)

/** A contract's verified ABI: from memory, else this browser's cache, else (only if `allow`) Sourcify. */
async function abi(chainId: number, address: Address, allow: boolean, retry: boolean): Promise<void> {
  const k = keyOf(chainId, address), generation = review
  // All callers can share the disk read. A click that grants network access while that read is pending
  // must still get a chance to fetch afterward, even if the first caller could only use the cache.
  if (!checked.has(k)) await once(`disk ${k}`, async () => {
    const r = await diskGet(k, chainId, address).catch(() => undefined)
    checked.add(k)
    if (r) set(abis, k, { state: 'ok', v: r })
  })
  if (!allow || generation !== review) return
  return once(`abi ${k}`, async () => {
    const had = abis.get(k)
    if (fresh(had) && !(retry && had!.state === 'error')) return
    set(abis, k, { state: 'loading' })
    try {
      const j = await get(chainId, address, 'abi,compilation.name', MAX_ABI_BYTES)
      if (j === undefined || j === ambiguous404) return set(abis, k, { state: 'missing', why: 'Not verified on Sourcify for this chain', at: net.now(), absent: j === undefined })
      const r = recordOf(j, chainId, address)
      set(abis, k, { state: 'ok', v: r })
      diskPut(k, r)
    } catch (e) { failed(abis, k, e) }
  })
}
/** Which implementation Sourcify resolves a proxy to: kept in memory for minutes only, and read again when `refresh`. */
function route(chainId: number, address: Address, refresh: boolean): Promise<void> {
  const k = keyOf(chainId, address)
  return once(`route ${k}`, async () => {
    const had = routes.get(k)
    if (had && !refresh && (had.state === 'loading' || had.state === 'error' || (had.state === 'ok' && currentRoute(had.v))
      || (had.state === 'missing' && net.now() - had.at < MISSING_TTL))) return
    if (had?.state !== 'ok') set(routes, k, { state: 'loading' }) // an older answer stays shown, as of its time, until the new one
    try {
      const j = await get(chainId, address, 'proxyResolution', MAX_ABI_BYTES, true)
      set(routes, k, j === undefined ? { state: 'missing', why: 'Not verified on Sourcify for this chain', at: net.now() } : { state: 'ok', v: routeOf(j, chainId, address) })
    } catch (e) { failed(routes, k, e) }
  })
}

// Only a 404 for the transaction's own Safe permits the extra read. A mismatched record is not a missing one.
// The proxy handles masterCopy() itself, so never interpret that selector using an implementation's ABI.
const viaSafe = (a: Entry<Record> | undefined, to: Address, sel: string, safe?: Address) =>
  a?.state === 'missing' && a.absent && safe?.toLowerCase() === to.toLowerCase() && sel.length === 10 && sel !== '0xa619486e'

/** Share one set of RPC reads across all calls to a Safe. Keep these routes separate from Sourcify's:
 * another transaction targeting this address as an external contract cannot use the Safe's route. */
function safeRoute(chainId: number, address: Address, refresh: boolean) {
  const k = safeKey(keyOf(chainId, address)), had = routes.get(k)
  if (had?.state === 'loading') return had.pending
  if (!refresh && had && (had.state === 'ok' ? currentRoute(had.v) : fresh(had))) return
  const loading: Entry<Route> = { state: 'loading' }
  const check = () => { if (routes.get(k) !== loading || !events.active()) throw superseded }
  set(routes, k, loading)
  return loading.pending = slot(() => net.readSafeProxy(chainId, address, check)).then(({ implementation, runtimeHash, blockNumber }) => {
    check()
    set(routes, k, { state: 'ok', v: { impls: [{ address: implementation, name: '' }], onchain: { runtimeHash, blockNumber }, at: net.now(), review } })
  }).catch(e => {
    if (routes.get(k) !== loading) return
    if (e === superseded || !events.active()) { routes.delete(k); events.changed(); return }
    // RPC errors can contain endpoint credentials. Only our own validation messages are safe to show.
    set(routes, k, e instanceof UnsafeTransaction ? { state: 'missing', why: e.message, at: net.now() }
      : { state: 'error', why: 'Could not resolve the Safe proxy on-chain', temporary: true })
  })
}

/**
 * Whatever explaining this call needs, as far as it can go: the contract's ABI, and if that doesn't have the function, the
 * proxy's implementation and its ABI. Without `allow` only this browser's cache is read. `force` (a person asked): failed
 * lookups are tried again and a proxy's implementation is read again. Never throws.
 */
export async function lookup(chainId: number, to: Address, data: Hex, allow: boolean, force = false, safe?: Address): Promise<void> {
  const k = keyOf(chainId, to), sel = data.slice(0, 10).toLowerCase(), generation = review
  await abi(chainId, to, allow, force)
  const a = abis.get(k)
  if (generation !== review) return
  const onchain = viaSafe(a, to, sel, safe)
  if (onchain) {
    if (allow) await safeRoute(chainId, to, force)
  } else {
    if (a?.state !== 'ok' || selectors(a.v).has(sel)) return
    if (allow) await route(chainId, to, force)
  }
  const r = routes.get(onchain ? safeKey(k) : k)
  if (generation === review && r?.state === 'ok' && currentRoute(r.v) && r.v.impls.length === 1) await abi(chainId, r.v.impls[0].address, allow, force)
}
/** lookup, in the background: for a render to call as often as it likes, since it starts nothing twice. */
export function want(chainId: number, to: Address, data: Hex, allow: boolean, safe?: Address) { void lookup(chainId, to, data, allow, false, safe) }

// ---- explaining a call

const bySelector = new WeakMap<Record, Map<string, AbiFunction[]>>()
function selectors(r: Record): Map<string, AbiFunction[]> {
  let m = bySelector.get(r)
  if (!m) {
    m = new Map()
    for (const f of r.fns) { try { const s = toFunctionSelector(f); m.set(s, [...(m.get(s) ?? []), f]) } catch {} }
    bySelector.set(r, m)
  }
  return m
}
/** Calldata decoded only if it is exactly what the function encodes for those arguments: no extra, short or odd bytes. */
export function exact(fn: AbiFunction, data: Hex): readonly unknown[] {
  if (data.slice(0, 10).toLowerCase() !== toFunctionSelector(fn)) throw new Error('Wrong selector')
  return exactArgs(fn, data)
}
// Once the selector has been matched, round-trip every argument byte. Recomputing the same
// function selector for both decode and encode dominates large reviews.
function exactArgs(fn: AbiFunction, data: Hex): readonly unknown[] {
  const payload = `0x${data.slice(10)}` as Hex
  const args = decodeAbiParameters(fn.inputs, payload)
  if (encodeAbiParameters(fn.inputs, args).toLowerCase() !== payload.toLowerCase()) throw new Error('Not canonical calldata')
  return args
}
const contract = ({ fns: _, ...c }: Record): Contract => c
/** One function in a record with this selector, if exactly one, decoding the bytes exactly. */
function decodeIn(r: Record, sel: string, data: Hex): { fn: AbiFunction; args: readonly unknown[] } | Look {
  const fns = selectors(r).get(sel) ?? []
  if (fns.length !== 1) return { state: 'final', why: `Its verified ABI has ${fns.length} functions with selector ${sel}` }
  try { return { fn: fns[0], args: exactArgs(fns[0], data) } } catch { return { state: 'final', why: `The bytes aren't exactly what ${fns[0].name} encodes` } }
}
const pending = (e: Entry<unknown> | undefined, idle: string, loading: string): Look | undefined =>
  !e ? { state: 'idle', why: idle } : e.state === 'loading' ? { state: 'loading', why: loading }
  : e.state === 'error' ? { state: 'error', why: e.why } : e.state === 'missing' ? { state: 'final', why: e.why } : undefined

// A review can reuse decoded calls while every record they consulted is still the same and fresh. Track
// misses and pending reads too, so their answers invalidate only the transactions that needed them.
type Dependencies = { abis: Map<string, Entry<Record> | undefined>; routes: Map<string, Entry<Route> | undefined> }
export function observe(chainId: number, safe?: Address) {
  const seen: Dependencies = { abis: new Map(), routes: new Map() }, generation = review
  return {
    explain: (to: Address, data: Hex, op = 0) => explain(chainId, to, data, seen, op === 0 ? safe : undefined),
    current() {
      if (generation !== review) return false
      for (const [k, a] of seen.abis) if (a !== abis.get(k) || (a && !fresh(a))) return false
      for (const [k, r] of seen.routes) if (r !== routes.get(k) || (r && !fresh(r)) || (r?.state === 'ok' && !currentRoute(r.v))) return false
      return true
    },
  }
}

/** What a call to `to` on `chainId` does, by its verified ABI as known here now; reads nothing, starts nothing. */
export function explain(chainId: number, to: Address, data: Hex, seen?: Dependencies, safe?: Address): Explained {
  const k = keyOf(chainId, to), sel = data.slice(0, 10).toLowerCase()
  if (data.length < 10) return { state: 'final', why: 'Too short for a function call' }
  const a = abis.get(k), available = fresh(a) ? a : undefined
  seen?.abis.set(k, a)
  const onchain = viaSafe(available, to, sel, safe)
  if (!onchain && available?.state !== 'ok') return pending(available, 'Not looked up on Sourcify yet', 'Looking up its verified ABI on Sourcify')!
  const called = available?.state === 'ok' ? available.v : undefined
  if (called && selectors(called).has(sel)) { const d = decodeIn(called, sel, data); return 'fn' in d ? { ...d, from: { called: contract(called) } } : d }
  // The contract has no such function: a proxy passes the call on to its implementation.
  const rk = onchain ? safeKey(k) : k, r = routes.get(rk)
  seen?.routes.set(rk, r)
  if (r?.state === 'ok' && !currentRoute(r.v)) return { state: 'idle', why: `Proxy resolution was last checked at ${new Date(r.v.at).toISOString()}. Refresh the implementation for this review.` }
  const notRoute = onchain ? pending(fresh(r) ? r : undefined, 'Safe proxy not checked yet', 'Resolving the Safe proxy on-chain')
    : pending(fresh(r) ? r : undefined, `Verified, without a function ${sel}: whether it's a proxy isn't looked up yet`, 'Looking up its proxy implementation on Sourcify')
  if (notRoute) return notRoute
  const { impls, at, onchain: proof } = (r as { v: Route }).v
  if (!impls.length) return { state: 'final', why: `Its verified ABI has no function with selector ${sel}, and Sourcify doesn't resolve it as a proxy` }
  if (impls.length > 1) return { state: 'final', why: `A proxy Sourcify resolves to ${impls.length} implementations: not decoded` }
  const ik = keyOf(chainId, impls[0].address), i = abis.get(ik)
  seen?.abis.set(ik, i)
  const notImpl = pending(fresh(i) ? i : undefined, "Its proxy implementation's ABI isn't looked up yet", "Looking up its implementation's verified ABI on Sourcify")
  if (notImpl) return notImpl.state === 'final' ? { ...notImpl, why: `Its implementation ${impls[0].address}: ${notImpl.why}` } : notImpl
  const impl = (i as { v: Record }).v
  if (!selectors(impl).has(sel)) return { state: 'final', why: `Neither the proxy nor its implementation has a function with selector ${sel}` }
  const d = decodeIn(impl, sel, data)
  if (!('fn' in d)) return d
  const implementation = { ...contract(impl), asOf: at }
  if (proof) return { ...d, from: { called: { chainId, address: getAddress(to), name: 'SafeProxy' }, impl: implementation, onchain: proof } }
  return { ...d, from: { called: contract(called!), impl: implementation } }
}

// ---- source code, only when asked

export type Source = { files: { name: string; content: string }[]; match: Match }
const sources = new Map<string, Promise<Source>>()
/** A verified contract's source files: one request per contract, made when someone asks to see it; never stored. */
export function source(chainId: number, address: Address): Promise<Source> {
  const k = keyOf(chainId, address)
  let p = sources.get(k)
  if (!p) {
    sources.set(k, (p = (async () => {
      const j = await get(chainId, getAddress(address), 'sources', MAX_SOURCE_BYTES)
      if (j === undefined) throw new Error('Not verified on Sourcify for this chain')
      const match = checkRecord(j, chainId, address)
      const files = Object.entries(j.sources && typeof j.sources === 'object' ? j.sources : {}).slice(0, 1000)
        .filter(([name, f]: [string, any]) => name.length <= 500 && typeof f?.content === 'string').map(([name, f]: [string, any]) => ({ name, content: f.content as string }))
      if (!files.length) throw new Error('Sourcify sent no source files')
      return { files, match }
    })()))
    p.catch(() => sources.delete(k)) // a failure can be tried again
  }
  return p
}
