// Verified ABIs from Sourcify, against a fake Sourcify: what is asked (and what never is), what an answer must be to be
// used, how a call is decoded from it, proxies, caching, rate limits, failures and source on request. No network.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { encodeFunctionData, getAddress, parseAbi, toFunctionSelector, type Address, type Hex } from 'viem'
import * as verified from '../src/verified'

const CHAIN = 10
const VAULT = '0x2889302a794dA87fBF1D6Db415C1492194663D13' as Address
const PROXY = getAddress('0x5fd27b6e0c3b2e6e8b3b8a1a45e1b02d2ec3e5c4')
const IMPL = '0x43506849D7C04F9138D1A2050bbF3A0c054402dd' as Address
const SAFE = '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address
const ABI = parseAbi([
  'function configureReserve(address reserve, uint256 limit)',
  'function setRoutes((address target, uint64 weight)[] routes, bytes32 tag)',
  'event Configured(address reserve)',
])
const configure = (limit: bigint) => encodeFunctionData({ abi: ABI, functionName: 'configureReserve', args: [SAFE, limit] })
const routes = encodeFunctionData({ abi: ABI, functionName: 'setRoutes', args: [[{ target: VAULT, weight: 3n }, { target: SAFE, weight: 2n ** 63n }], `0x${'ab'.repeat(32)}`] })

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> }
let asked: { url: URL; init: RequestInit }[] = [], answer: (url: URL) => Answer | Promise<Answer>, clock = 1_000_000
const record = (address: Address, extra: object, chainId = CHAIN) => ({ chainId: String(chainId), address, match: 'match', runtimeMatch: 'exact_match', creationMatch: 'match', ...extra })
beforeEach(() => {
  verified.reset(); asked = []; clock = 1_000_000
  verified.net.now = () => clock
  verified.net.wait = async () => {}
  verified.net.timeoutMs = 15_000
  verified.net.fetch = async (u, init) => {
    const url = new URL(u)
    asked.push({ url, init })
    const a = await answer(url)
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'content-type': 'application/json', ...a.headers } })
  }
  answer = url => (url.searchParams.get('fields') === 'abi,compilation.name' ? { body: record(VAULT, { abi: ABI, compilation: { name: 'ReserveVault' } }) } : { status: 404 })
})
afterEach(() => { verified.events.changed = () => {} })
const fields = () => asked.map(a => `${a.url.pathname.split('/').slice(-1)[0].slice(0, 6)} ${a.url.searchParams.get('fields')}`)

test('a request names the chain, the contract and the fields: nothing of the call, no cookies, no referrer', async () => {
  const data = configure(372819n)
  await verified.lookup(CHAIN, VAULT, data, true)
  expect(asked).toHaveLength(1)
  const [{ url, init }] = asked
  expect(url.href).toBe(`https://sourcify.dev/server/v2/contract/10/${VAULT}?fields=abi,compilation.name`)
  expect(url.href.toLowerCase()).not.toContain(SAFE.slice(2).toLowerCase())
  expect(url.href).not.toContain(data.slice(10, 30))
  expect([init.method, init.credentials, init.referrerPolicy, init.redirect, init.body]).toEqual(['GET', 'omit', 'no-referrer', 'error', undefined])
  // Decoded exactly, by the verified ABI, saying from which contract and how Sourcify matched it.
  const e = verified.explain(CHAIN, VAULT, data)
  if (!('fn' in e)) throw new Error(e.why)
  expect([e.fn.name, e.args, e.from.called.name, e.from.called.match, e.from.impl]).toEqual(['configureReserve', [SAFE, 372819n], 'ReserveVault', 'exact_match', undefined])
  // Arrays of tuples keep their structure; the same ABI, no second request.
  const r = verified.explain(CHAIN, VAULT, routes)
  if (!('fn' in r)) throw new Error(r.why)
  expect(r.args).toEqual([[{ target: VAULT, weight: 3n }, { target: SAFE, weight: 2n ** 63n }], `0x${'ab'.repeat(32)}`])
  expect(asked).toHaveLength(1)
})

test('twenty calls to one contract cost one request, at once or later; nothing goes out unless allowed', async () => {
  await Promise.all([verified.lookup(CHAIN, VAULT, configure(1n), false), verified.lookup(CHAIN, VAULT, configure(2n), false)])
  expect(asked).toHaveLength(0)
  expect(verified.explain(CHAIN, VAULT, configure(1n))).toEqual({ state: 'idle', why: 'Not looked up on Sourcify yet' })
  let changes = 0
  verified.events.changed = () => changes++
  await Promise.all(Array.from({ length: 20 }, (_, i) => verified.lookup(CHAIN, VAULT, configure(BigInt(i)), true)))
  for (let i = 0; i < 20; i++) verified.want(CHAIN, VAULT, configure(BigInt(i)), true)
  await verified.lookup(CHAIN, VAULT, configure(5n), true)
  expect(asked).toHaveLength(1)
  expect(changes).toBe(2) // looking it up, then its answer
  // The same address on another chain is another contract.
  await verified.lookup(1, VAULT, configure(1n), true)
  expect(asked.map(a => a.url.pathname)).toEqual([`/server/v2/contract/10/${VAULT}`, `/server/v2/contract/1/${VAULT}`])
})

test('a click during a cache-only lookup can load verified details immediately', async () => {
  const data = configure(2n)
  await Promise.all([verified.lookup(CHAIN, VAULT, data, false), verified.lookup(CHAIN, VAULT, data, true, true)])
  expect(asked).toHaveLength(1)
  expect('fn' in verified.explain(CHAIN, VAULT, data)).toBe(true)
})

test('an answer counts only for the very chain and contract asked about, with its deployed code matched', async () => {
  const data = configure(7n)
  const why = async (body: unknown, status = 200) => {
    // Not a proxy, as Sourcify says of any contract it has verified.
    verified.reset(); answer = url => (url.searchParams.get('fields') === 'proxyResolution' ? { body: record(VAULT, { proxyResolution: { isProxy: false, proxyType: null, implementations: [] } }) } : { status, body })
    await verified.lookup(CHAIN, VAULT, data, true)
    const e = verified.explain(CHAIN, VAULT, data)
    return 'fn' in e ? 'decoded' : `${e.state}: ${e.why}`
  }
  expect(await why(record(VAULT, { abi: ABI }))).toBe('decoded')
  expect(await why(record(VAULT, { abi: ABI }, 1))).toBe('error: Sourcify: Sourcify answered about another contract')
  expect(await why(record(PROXY, { abi: ABI }))).toBe('error: Sourcify: Sourcify answered about another contract')
  expect(await why({ ...record(VAULT, { abi: ABI }), runtimeMatch: null, creationMatch: 'exact_match' })).toBe("final: Sourcify's record doesn't match the code deployed there")
  expect(await why({ match: null, runtimeMatch: null, chainId: '10', address: VAULT }, 404)).toBe('final: Not verified on Sourcify for this chain')
  expect(await why(record(VAULT, { abi: 'nope' }))).toBe('error: Sourcify: Its ABI is not readable')
  expect(await why('<html>', 200)).toBe('error: Sourcify: Sourcify answered about another contract')
  // Names and types that aren't an ABI's are dropped, with their function: never shown, never decoded with.
  const bad = (f: object) => [{ type: 'function', name: 'configureReserve', inputs: [{ name: 'reserve', type: 'address' }, { name: 'limit', type: 'uint256' }], ...f }]
  for (const f of [{ name: 'configure<img>' }, { inputs: [{ name: 'a b', type: 'address' }, { name: 'limit', type: 'uint256' }] }, { inputs: [{ name: 'reserve', type: 'address' }, { name: 'limit', type: 'uint257' }] }])
    expect(await why(record(VAULT, { abi: bad(f) }))).toMatch(/^final: Its verified ABI has no function with selector/)
  // Two functions claiming one selector: not decoded with either.
  const twice = [...bad({}), { ...bad({})[0], inputs: [{ name: 'x', type: 'address' }, { name: 'y', type: 'uint256' }] }]
  expect(await why(record(VAULT, { abi: twice }))).toBe(`final: Its verified ABI has 2 functions with selector ${data.slice(0, 10)}`)
  // Bytes the verified function doesn't encode exactly.
  verified.reset(); answer = () => ({ body: record(VAULT, { abi: ABI }) })
  await verified.lookup(CHAIN, VAULT, `${data}00`, true)
  expect(verified.explain(CHAIN, VAULT, `${data}00`)).toEqual({ state: 'final', why: "The bytes aren't exactly what configureReserve encodes" })
})

test('a proxy without the function: its one implementation, resolved on request, decodes it, bound to both', async () => {
  const data = configure(9n), proxyAbi = parseAbi(['function upgradeTo(address impl)'])
  let impls: object[] = [{ address: IMPL, name: 'ReserveV2' }]
  answer = url => {
    const f = url.searchParams.get('fields'), at = url.pathname.split('/').pop() as Address
    if (f === 'proxyResolution') return { body: record(PROXY, { proxyResolution: { isProxy: true, proxyType: 'EIP1967Proxy', implementations: impls } }) }
    return { body: record(at, { abi: at === PROXY ? proxyAbi : ABI, compilation: { name: at === PROXY ? 'ReserveProxy' : 'ReserveV2' }, runtimeMatch: at === PROXY ? 'match' : 'exact_match' }) }
  }
  await verified.lookup(CHAIN, PROXY, data, true)
  expect(fields()).toEqual([`${PROXY.slice(0, 6)} abi,compilation.name`, `${PROXY.slice(0, 6)} proxyResolution`, `${IMPL.slice(0, 6)} abi,compilation.name`])
  const e = verified.explain(CHAIN, PROXY, data)
  if (!('fn' in e)) throw new Error(e.why)
  expect([e.fn.name, e.from.called.address, e.from.called.name, e.from.called.match, e.from.impl?.address, e.from.impl?.name, e.from.impl?.match, e.from.impl?.asOf])
    .toEqual(['configureReserve', PROXY, 'ReserveProxy', 'match', IMPL, 'ReserveV2', 'exact_match', clock])
  // The proxy's own function needs no resolving.
  expect('fn' in verified.explain(CHAIN, PROXY, encodeFunctionData({ abi: proxyAbi, functionName: 'upgradeTo', args: [IMPL] }))).toBe(true)
  // The mapping is as of when it was read: kept minutes, then read again (the ABIs, once).
  await verified.lookup(CHAIN, PROXY, data, true)
  expect(asked).toHaveLength(3)
  clock += 11 * 60_000
  await verified.lookup(CHAIN, PROXY, data, true)
  expect(fields().slice(3)).toEqual([`${PROXY.slice(0, 6)} proxyResolution`])
  expect(asked[3].init.cache).toBe('no-cache')
  verified.beginReview()
  await verified.lookup(CHAIN, PROXY, data, false)
  expect(verified.explain(CHAIN, PROXY, data)).toMatchObject({ state: 'idle' })
  expect(asked).toHaveLength(4)
  await verified.lookup(CHAIN, PROXY, data, true)
  expect(fields().slice(4)).toEqual([`${PROXY.slice(0, 6)} proxyResolution`])
  expect('fn' in verified.explain(CHAIN, PROXY, data)).toBe(true)
  // Asked for again (Load verified details), it's read again at once; now it resolves to two: not decoded.
  impls = [{ address: IMPL, name: 'A' }, { address: VAULT, name: 'B' }]
  await verified.lookup(CHAIN, PROXY, data, true, true)
  expect(verified.explain(CHAIN, PROXY, data)).toEqual({ state: 'final', why: 'A proxy Sourcify resolves to 2 implementations: not decoded' })
  impls = []
  await verified.lookup(CHAIN, PROXY, data, true, true)
  expect(verified.explain(CHAIN, PROXY, data)).toMatchObject({ state: 'final', why: expect.stringContaining("doesn't resolve it as a proxy") })
  // Not allowed: the proxy's own ABI may come from cache, but nothing is resolved.
  verified.reset(); asked = []
  await verified.lookup(CHAIN, PROXY, data, false)
  expect([asked.length, verified.explain(CHAIN, PROXY, data).hasOwnProperty('fn')]).toEqual([0, false])
})

test("misses are remembered briefly, failures until someone tries again, and a busy Sourcify is waited out", async () => {
  const data = configure(1n)
  answer = () => ({ status: 404 })
  await verified.lookup(CHAIN, VAULT, data, true); await verified.lookup(CHAIN, VAULT, data, true)
  expect(asked).toHaveLength(1)
  clock += 11 * 60_000
  await verified.lookup(CHAIN, VAULT, data, true)
  expect(asked).toHaveLength(2)

  verified.reset(); asked = []
  answer = () => ({ status: 500 })
  await verified.lookup(CHAIN, VAULT, data, true); await verified.lookup(CHAIN, VAULT, data, true)
  expect([asked.length, verified.explain(CHAIN, VAULT, data)]).toEqual([1, { state: 'error', why: 'Sourcify: It answered 500' }])
  answer = () => ({ body: record(VAULT, { abi: ABI }) })
  await verified.lookup(CHAIN, VAULT, data, true, true)
  expect([asked.length, 'fn' in verified.explain(CHAIN, VAULT, data)]).toEqual([2, true])

  verified.reset(); asked = []
  const waits: number[] = []
  verified.net.wait = async ms => { waits.push(ms); clock += ms }
  let busy = 2
  answer = () => (busy-- > 0 ? { status: 429, headers: { 'retry-after': '7' } } : { body: record(VAULT, { abi: ABI }) })
  await verified.lookup(CHAIN, VAULT, data, true)
  expect([asked.length, waits, 'fn' in verified.explain(CHAIN, VAULT, data)]).toEqual([3, [7000, 7000], true])
  verified.reset(); asked = []; busy = 5
  await verified.lookup(CHAIN, VAULT, data, true)
  expect([asked.length, verified.explain(CHAIN, VAULT, data)]).toEqual([3, { state: 'error', why: 'Sourcify: Busy (429). Retry in 7 seconds' }])
  verified.reset(); asked = []
  answer = () => ({ status: 429, headers: { 'retry-after': '180' } })
  await verified.lookup(CHAIN, VAULT, data, true)
  await verified.lookup(CHAIN, PROXY, data, true)
  expect(asked).toHaveLength(1)
  clock += 180_001
  await verified.lookup(CHAIN, PROXY, data, true, true)
  expect(asked).toHaveLength(2)
})

test('no answer in time, an answer too large, and many contracts at once stay within bounds', async () => {
  const data = configure(1n)
  verified.net.timeoutMs = 20
  verified.net.fetch = (_, init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
  await verified.lookup(CHAIN, VAULT, data, true)
  expect(verified.explain(CHAIN, VAULT, data)).toEqual({ state: 'error', why: 'Sourcify: No answer in time' })

  verified.reset()
  verified.net.fetch = async () => new Response(JSON.stringify({ abi: 'x'.repeat(5 << 20) }), { headers: { 'content-type': 'application/json' } })
  await verified.lookup(CHAIN, VAULT, data, true)
  expect(verified.explain(CHAIN, VAULT, data)).toEqual({ state: 'error', why: 'Sourcify: Its answer is too large' })

  verified.reset()
  let now = 0, most = 0
  let onSaturated!: () => void, release!: () => void
  const saturated = new Promise<void>(resolve => { onSaturated = resolve })
  const hold = new Promise<void>(resolve => { release = resolve })
  verified.net.fetch = async u => {
    most = Math.max(most, ++now)
    if (now === 4) onSaturated()
    await hold
    now--
    const at = new URL(u).pathname.split('/').pop()!
    return new Response(JSON.stringify(record(at as Address, { abi: ABI })))
  }
  const many = Array.from({ length: 10 }, (_, i) => `0x${String(i + 1).padStart(40, '0')}` as Address)
  const all = Promise.all(many.map(a => verified.lookup(CHAIN, a, data, true)))
  await saturated
  release()
  await all
  expect(most).toBe(4)
  expect(many.every(a => 'fn' in verified.explain(CHAIN, a, data))).toBe(true)
})

test('source code: fetched once per contract when asked, every file kept apart, and tried again after a failure', async () => {
  let fail = true
  answer = url => {
    if (url.searchParams.get('fields') !== 'sources') return { status: 404 }
    if (fail) return { status: 502 }
    return { body: record(VAULT, { sources: { 'src/ReserveVault.sol': { content: 'contract ReserveVault { /* <b>not markup</b> */ }' }, 'lib/Math.sol': { content: 'library Math {}' }, 'bad.sol': { nope: 1 } } }) }
  }
  await expect(verified.source(CHAIN, VAULT)).rejects.toThrow('It answered 502')
  fail = false
  const [a, b] = await Promise.all([verified.source(CHAIN, VAULT), verified.source(CHAIN, VAULT)])
  expect(a).toBe(b)
  expect(a.files.map(f => f.name)).toEqual(['src/ReserveVault.sol', 'lib/Math.sol'])
  expect(a.files[0].content).toContain('<b>not markup</b>')
  await verified.source(CHAIN, VAULT)
  expect(fields()).toEqual([`${VAULT.slice(0, 6)} sources`, `${VAULT.slice(0, 6)} sources`])
  expect(verified.repoLink(CHAIN, VAULT.toLowerCase())).toBe(`https://repo.sourcify.dev/10/${VAULT}`)
  expect(toFunctionSelector(ABI[0] as any)).toBe(configure(0n).slice(0, 10) as Hex)
})
