// What an external contract's call does, from the contract's verified ABI on Sourcify, looked up from this browser: no
// backend, no key, no list of contracts kept here. A request names a chain, a contract address and the fields wanted, and
// nothing else: never calldata, arguments, a Safe transaction hash, a signature or this page's address. A lookup never
// changes what is signed; a call it can't explain exactly stays shown as its selector and bytes.
import { decodeFunctionData, encodeFunctionData, getAddress, isAddress, toFunctionSelector, type AbiFunction, type AbiParameter, type Address, type Hex } from 'viem'

export const SOURCIFY = 'https://sourcify.dev/server'
/** Sourcify's own page for a verified contract: its files, compiler settings and match. */
export const repoLink = (chainId: number, address: string) => `https://repo.sourcify.dev/${chainId}/${getAddress(address)}`

/** How requests go out, and the clock: replaced in tests. */
export const net = { fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init), timeoutMs: 15_000, now: () => Date.now(), wait: (ms: number) => new Promise<void>(r => setTimeout(r, ms)) }
/** Called whenever something looked up arrives, so the review can show it. */
export const events = { changed: () => {} }

const MAX_ABI_BYTES = 4 << 20, MAX_SOURCE_BYTES = 16 << 20, MAX_ITEMS = 5000, PARALLEL = 4
const OK_TTL = 7 * 86_400_000, MISSING_TTL = 10 * 60_000, ROUTE_TTL = 10 * 60_000, MAX_RETRY_WAIT = 60_000, RETRIES = 2

/** How Sourcify matched a contract's deployed code to its source: 'exact_match' includes the metadata hash, 'match' doesn't. */
export type Match = 'match' | 'exact_match'
/** A contract Sourcify verified at this address on this chain (`at`: when it was read from Sourcify). */
export type Contract = { chainId: number; address: Address; name: string; match: Match; at: number }
type Record = Contract & { fns: AbiFunction[] }
/**
 * Where a decoded call's ABI came from: the contract called, or for a proxy whose own ABI doesn't have the function, the
 * one implementation Sourcify resolved it to, as of `asOf`.
 */
export type Origin = { called: Contract; impl?: Contract & { asOf: number } }
/** Why an external call isn't decoded: not looked up (yet), being looked up, the lookup failed, or it can't be. */
export type Look = { state: 'idle' | 'loading' | 'error' | 'final'; why: string }
export type Explained = { fn: AbiFunction; args: readonly unknown[]; from: Origin } | Look

type Entry<T> = { state: 'loading' } | { state: 'ok'; v: T } | { state: 'missing'; why: string; at: number } | { state: 'error'; why: string }
type Route = { impls: { address: Address; name: string }[]; at: number; review: number }
let review = 0
/** An implementation can change between reviews even if both verified ABI records are still useful. */
export function beginReview() { review++ }
const currentRoute = (r: Route) => r.review === review && net.now() - r.at < ROUTE_TTL
const abis = new Map<string, Entry<Record>>(), routes = new Map<string, Entry<Route>>()
const keyOf = (chainId: number, a: string) => `${chainId}:${a.toLowerCase()}`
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
let busyUntil = 0
const retryAfter = (h: string | null) => {
  const s = h && /^\d+$/.test(h.trim()) ? Number(h) * 1000 : h ? Date.parse(h) - net.now() : NaN
  return Math.max(Number.isFinite(s) ? s : 5000, 1000)
}
async function body(res: Response, max: number): Promise<any> {
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new Failed('Its answer is too large')
  if (!res.body) { const t = await res.text(); if (t.length > max) throw new Failed('Its answer is too large'); return JSON.parse(t) }
  const reader = res.body.getReader(), parts: Uint8Array[] = []
  for (let n = 0; ;) {
    const { done, value } = await reader.read()
    if (done) break
    if ((n += value.length) > max) { await reader.cancel().catch(() => {}); throw new Failed('Its answer is too large') }
    parts.push(value)
  }
  return JSON.parse(new TextDecoder().decode(await new Blob(parts as BlobPart[]).arrayBuffer()))
}
/**
 * One GET of a contract's record: undefined when Sourcify has none. Only the chain id, the address and the fields go:
 * no cookies, no referrer, nothing of the page. Rate limits are waited out a couple of times; then it fails.
 */
async function get(chainId: number, address: Address, fields: string, max: number, fresh = false): Promise<any | undefined> {
  const url = `${SOURCIFY}/v2/contract/${chainId}/${address}?fields=${fields}`
  for (let tries = 0; ; tries++) {
    try {
      return await slot(async () => {
        const remaining = busyUntil - net.now()
        if (remaining > 0) throw new Failed(`Rate limited. Retry in ${Math.ceil(remaining / 1000)} seconds`, remaining)
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), net.timeoutMs)
        try {
          const res = await net.fetch(url, {
            method: 'GET', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
            cache: fresh ? 'no-cache' : 'default', headers: { accept: 'application/json' }, signal: ctl.signal,
          }).catch(e => { throw new Failed(ctl.signal.aborted ? 'No answer in time' : `Unreachable (${e?.message ?? e})`) })
          if (res.status === 404) return undefined
          if (res.status === 429 || res.status === 503) {
            const delay = retryAfter(res.headers.get('retry-after'))
            busyUntil = Math.max(busyUntil, net.now() + delay)
            throw new Failed(`Busy (${res.status}). Retry in ${Math.ceil(delay / 1000)} seconds`, delay)
          }
          if (!res.ok) throw new Failed(`It answered ${res.status}`)
          return await body(res, max).catch(e => { throw e instanceof Failed ? e : new Failed(ctl.signal.aborted ? 'No answer in time' : 'Its answer is not readable') })
        } finally { clearTimeout(timer) }
      })
    } catch (e) {
      if (!(e instanceof Failed) || e.retryAfter === undefined || tries >= RETRIES || e.retryAfter > MAX_RETRY_WAIT) throw e
      await net.wait(e.retryAfter)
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
  if (!j || typeof j !== 'object' || String(j.chainId) !== String(chainId) || typeof j.address !== 'string' || j.address.toLowerCase() !== address.toLowerCase())
    throw new Failed('Sourcify answered about another contract')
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
const DB = { name: 'safesync-verified', store: 'abi', maxEntries: 300, maxBytes: 8 << 20 }
let db: Promise<IDBDatabase | undefined> | undefined
function open(): Promise<IDBDatabase | undefined> {
  return (db ??= new Promise(resolve => {
    try {
      const rq = indexedDB.open(DB.name, 1)
      rq.onupgradeneeded = () => rq.result.createObjectStore(DB.store)
      rq.onsuccess = () => resolve(rq.result)
      rq.onerror = () => resolve(undefined)
      rq.onblocked = () => resolve(undefined)
    } catch { resolve(undefined) }
  }))
}
const ask = <T>(rq: IDBRequest<T>) => new Promise<T>((resolve, reject) => { rq.onsuccess = () => resolve(rq.result); rq.onerror = () => reject(rq.error) })
async function diskGet(k: string, chainId: number, address: Address): Promise<Record | undefined> {
  const d = await open()
  if (!d) return
  const v: any = await ask(d.transaction(DB.store).objectStore(DB.store).get(k)).catch(() => undefined)
  const r = v?.r
  if (!r || r.chainId !== chainId || typeof r.address !== 'string' || r.address.toLowerCase() !== address.toLowerCase() || !Array.isArray(r.fns)) return
  if (!(r.match === 'match' || r.match === 'exact_match') || typeof r.at !== 'number' || net.now() - r.at > OK_TTL || net.now() < r.at) return
  const fns = r.fns.map(fnOf)
  if (!fns.every(Boolean)) return
  return { chainId, address: getAddress(address), name: typeof r.name === 'string' && (!r.name || IDENT.test(r.name)) ? r.name : '', match: r.match, at: r.at, fns }
}
async function diskPut(k: string, r: Record) {
  const d = await open()
  if (!d) return
  try {
    const size = JSON.stringify(r).length, st = d.transaction(DB.store, 'readwrite').objectStore(DB.store)
    await ask(st.put({ r, size }, k))
    const all: { k: string; at: number; size: number }[] = []
    await new Promise<void>((resolve, reject) => {
      const c = st.openCursor()
      c.onsuccess = () => { const x = c.result; if (!x) return resolve(); all.push({ k: String(x.key), at: x.value?.r?.at ?? 0, size: x.value?.size ?? 0 }); x.continue() }
      c.onerror = () => reject(c.error)
    })
    all.sort((a, b) => b.at - a.at) // newest first; the oldest go
    let bytes = 0
    for (const [i, x] of all.entries()) if ((bytes += x.size) > DB.maxBytes || i >= DB.maxEntries) st.delete(x.k)
  } catch {}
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
const fresh = (e: Entry<unknown> | undefined) => !!e && (e.state !== 'missing' || net.now() - e.at < MISSING_TTL) && (e.state !== 'ok' || net.now() - (e.v as Contract).at < OK_TTL)

/** A contract's verified ABI: from memory, else this browser's cache, else (only if `allow`) Sourcify. */
async function abi(chainId: number, address: Address, allow: boolean, retry: boolean): Promise<void> {
  const k = keyOf(chainId, address)
  // All callers can share the disk read. A click that grants network access while that read is pending
  // must still get a chance to fetch afterward, even if the first caller could only use the cache.
  if (!checked.has(k)) await once(`disk ${k}`, async () => {
    const r = await diskGet(k, chainId, address).catch(() => undefined)
    checked.add(k)
    if (r) set(abis, k, { state: 'ok', v: r })
  })
  if (!allow) return
  return once(`abi ${k}`, async () => {
    const had = abis.get(k)
    if (fresh(had) && !(retry && had!.state === 'error')) return
    set(abis, k, { state: 'loading' })
    try {
      const j = await get(chainId, address, 'abi,compilation.name', MAX_ABI_BYTES)
      if (j === undefined) return set(abis, k, { state: 'missing', why: 'Not verified on Sourcify for this chain', at: net.now() })
      const r = recordOf(j, chainId, address)
      set(abis, k, { state: 'ok', v: r })
      diskPut(k, r)
    } catch (e) {
      set(abis, k, e instanceof Unmatched ? { state: 'missing', why: e.message, at: net.now() } : { state: 'error', why: `Sourcify: ${wrong(e)}` })
    }
  })
}
/** Which implementation Sourcify resolves a proxy to: kept in memory for minutes only, and read again when `refresh`. */
function route(chainId: number, address: Address, allow: boolean, refresh: boolean): Promise<void> {
  const k = keyOf(chainId, address)
  return once(`route ${k}`, async () => {
    const had = routes.get(k)
    if (!allow) return
    if (had && !refresh && (had.state === 'loading' || had.state === 'error' || (had.state === 'ok' && currentRoute(had.v))
      || (had.state === 'missing' && net.now() - had.at < MISSING_TTL))) return
    if (had?.state !== 'ok') set(routes, k, { state: 'loading' }) // an older answer stays shown, as of its time, until the new one
    try {
      const j = await get(chainId, address, 'proxyResolution', MAX_ABI_BYTES, true)
      set(routes, k, j === undefined ? { state: 'missing', why: 'Not verified on Sourcify for this chain', at: net.now() } : { state: 'ok', v: routeOf(j, chainId, address) })
    } catch (e) {
      set(routes, k, e instanceof Unmatched ? { state: 'missing', why: e.message, at: net.now() } : { state: 'error', why: `Sourcify: ${wrong(e)}` })
    }
  })
}

/**
 * Whatever explaining this call needs, as far as it can go: the contract's ABI, and if that doesn't have the function, the
 * proxy's implementation and its ABI. Without `allow` only this browser's cache is read. `force` (a person asked): failed
 * lookups are tried again and a proxy's implementation is read again. Never throws.
 */
export async function lookup(chainId: number, to: Address, data: Hex, allow: boolean, force = false): Promise<void> {
  const k = keyOf(chainId, to), sel = data.slice(0, 10).toLowerCase()
  await abi(chainId, to, allow, force)
  const a = abis.get(k)
  if (a?.state !== 'ok' || selectors(a.v).has(sel)) return
  await route(chainId, to, allow, force)
  const r = routes.get(k)
  if (r?.state === 'ok' && r.v.impls.length === 1) await abi(chainId, r.v.impls[0].address, allow, force)
}
/** lookup, in the background: for a render to call as often as it likes, since it starts nothing twice. */
export function want(chainId: number, to: Address, data: Hex, allow: boolean) { void lookup(chainId, to, data, allow) }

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
  const d = decodeFunctionData({ abi: [fn], data })
  if (encodeFunctionData({ abi: [fn], functionName: fn.name, args: d.args } as any).toLowerCase() !== data.toLowerCase()) throw new Error('Not canonical calldata')
  return d.args ?? []
}
const contract = ({ fns: _, ...c }: Record): Contract => c
/** One function in a record with this selector, if exactly one, decoding the bytes exactly. */
function decodeIn(r: Record, sel: string, data: Hex): { fn: AbiFunction; args: readonly unknown[] } | Look {
  const fns = selectors(r).get(sel) ?? []
  if (fns.length !== 1) return { state: 'final', why: `Its verified ABI has ${fns.length} functions with selector ${sel}` }
  try { return { fn: fns[0], args: exact(fns[0], data) } } catch { return { state: 'final', why: `The bytes aren't exactly what ${fns[0].name} encodes` } }
}
const pending = (e: Entry<unknown> | undefined, idle: string, loading: string): Look | undefined =>
  !e ? { state: 'idle', why: idle } : e.state === 'loading' ? { state: 'loading', why: loading }
  : e.state === 'error' ? { state: 'error', why: e.why } : e.state === 'missing' ? { state: 'final', why: e.why } : undefined

/** What a call to `to` on `chainId` does, by its verified ABI as known here now; reads nothing, starts nothing. */
export function explain(chainId: number, to: Address, data: Hex): Explained {
  const k = keyOf(chainId, to), sel = data.slice(0, 10).toLowerCase()
  if (data.length < 10) return { state: 'final', why: 'Too short for a function call' }
  const a = abis.get(k), not = pending(fresh(a) ? a : undefined, 'Not looked up on Sourcify yet', 'Looking up its verified ABI on Sourcify')
  if (not) return not
  const called = (a as { v: Record }).v
  if (selectors(called).has(sel)) { const d = decodeIn(called, sel, data); return 'fn' in d ? { ...d, from: { called: contract(called) } } : d }
  // The contract has no such function: a proxy passes the call on to its implementation.
  const r = routes.get(k)
  if (r?.state === 'ok' && !currentRoute(r.v)) return { state: 'idle', why: `Proxy resolution was last checked at ${new Date(r.v.at).toISOString()}. Refresh the implementation for this review.` }
  const notRoute = pending(fresh(r) ? r : undefined, `Verified, without a function ${sel}: whether it's a proxy isn't looked up yet`, 'Looking up its proxy implementation on Sourcify')
  if (notRoute) return notRoute
  const { impls, at } = (r as { v: Route }).v
  if (!impls.length) return { state: 'final', why: `Its verified ABI has no function with selector ${sel}, and Sourcify doesn't resolve it as a proxy` }
  if (impls.length > 1) return { state: 'final', why: `A proxy Sourcify resolves to ${impls.length} implementations: not decoded` }
  const ik = keyOf(chainId, impls[0].address), i = abis.get(ik)
  const notImpl = pending(fresh(i) ? i : undefined, "Its proxy implementation's ABI isn't looked up yet", "Looking up its implementation's verified ABI on Sourcify")
  if (notImpl) return notImpl.state === 'final' ? { ...notImpl, why: `Its implementation ${impls[0].address}: ${notImpl.why}` } : notImpl
  const impl = (i as { v: Record }).v
  if (!selectors(impl).has(sel)) return { state: 'final', why: `Neither the proxy nor its implementation has a function with selector ${sel}` }
  const d = decodeIn(impl, sel, data)
  return 'fn' in d ? { ...d, from: { called: contract(called), impl: { ...contract(impl), asOf: at } } } : d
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
