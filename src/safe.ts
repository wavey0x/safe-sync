// Core logic: parse the proposer's input, build one Safe transaction per target,
// hash/simulate/sign/execute it. No UI and no network state beyond RPC reads.
import {
  bytesToHex, concat, createPublicClient, decodeAbiParameters, decodeFunctionData, encodeFunctionData, encodePacked,
  getAddress, hashDomain, hashMessage, hashStruct, hashTypedData, fallback, hexToBigInt, hexToBytes, http, isAddress, keccak256,
  parseAbi, parseAbiItem, parseEther, recoverAddress, size, slice, toHex,
  type AbiFunction, type AbiParameter, type Address, type Hex, type PublicClient,
} from 'viem'
import { mainnet } from 'viem/chains'
import { normalize } from 'viem/ens'
import { CHAINS, type Chain } from './chains'
import type { Explained, Look, Origin } from './verified'

export type Call = { to: Address; value: bigint; data: Hex }
export type Tx = { chainId: number; safe: Address; nonce: number; to: Address; value: string; data: Hex; operation: 0 | 1 }
export type Target = { chainId: number; safe: Address }
/**
 * How signers' approvals reach whoever executes: the chain's Safe service (the default), signatures shared in links
 * ('link'), or approveHash on the Safe itself ('onchain'). The last two never contact a Safe service.
 */
export type Signing = 'service' | 'link' | 'onchain'
export const SIGNINGS: readonly Signing[] = ['service', 'link', 'onchain']
/** `signing` is set only for the two modes without the Safe service: an ordinary link has none, as before. */
export type Batch = { title: string; created: number; txs: Tx[]; labels: Record<string, string>; src: unknown; signing?: Exclude<Signing, 'service'> }
export const signingOf = (b: Pick<Batch, 'signing'>): Signing => b.signing ?? 'service'

export const ZERO = '0x0000000000000000000000000000000000000000' as Address
const SENTINEL = '0x0000000000000000000000000000000000000001' as Address
export const VERSIONS = ['1.3.0', '1.4.1', '1.5.0']

export const SAFE_ABI = parseAbi([
  'function VERSION() view returns (string)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function simulateAndRevert(address targetContract, bytes calldataPayload)',
  'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
  'function changeThreshold(uint256 _threshold)',
  'function enableModule(address module)',
  'function disableModule(address prevModule, address module)',
  'function setGuard(address guard)',
  'function setFallbackHandler(address handler)',
])
const MULTISEND_ABI = parseAbi(['function multiSend(bytes transactions) payable'])
const ACCESSOR_ABI = parseAbi(['function simulate(address to, uint256 value, bytes data, uint8 operation) returns (uint256 estimate, bool success, bytes returnData)'])
// Canonical, eip155 and zkSync deployments (1.3.0, 1.4.1, 1.5.0). Any version works with any Safe >= 1.3.0;
// the first one deployed on the chain is used. 1.3.0 canonical first, as Safe{Wallet}'s Transaction Builder does.
const MULTISEND_CALL_ONLY = [
  '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', '0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B', '0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
  '0xA83c336B20401Af773B6219BA5027174338D1836', '0xf220D3b4DFb23C4ade8C88E526C1353AbAcbC38F', '0x0408EF011960d02349d50286D20531229BCef773',
] as Address[]
const SIMULATE_TX_ACCESSOR = [
  '0x59AD6735bCd8152B84860Cb256dD9e96b85F69Da', '0x727a77a074D1E6c4530e814F89E618a3298FC044', '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199',
  '0x07EfA797c55B5DdE3698d876b277aBb6B893654C', '0x4191E2e12E8BC5002424CE0c51f9947b02675a44', '0xdd35026932273768A3e31F4efF7313B5B7A7199d',
] as Address[]
const MULTISEND_SET = new Set([...MULTISEND_CALL_ONLY, '0xA238CBeb142c10Ef7Ad8442C6D1f9E89e07e7761', '0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526', '0x998739BFdAAdde7C933B942a68053933098f9EDa'].map(a => a.toLowerCase()))

// ---------------------------------------------------------------- chains & RPC

export const config = { rpc: {} as Record<number, string> }

/** What the user changed in Settings, by chain id. Everywhere else the defaults in src/chains.ts apply. */
export type Settings = { apiKey: string; rpc: Record<number, string>; service: Record<number, string> }
/** Saved settings, from this format or the older one ("chain url" text lines); anything unreadable is dropped. */
export function settingsFrom(raw: any): Settings {
  const byChain = (v: unknown): Record<number, string> => {
    const pairs = typeof v === 'string'
      ? v.split('\n').map(l => l.trim().split(/\s+/)).map(([k = '', url = '']) => [/^\d+$/.test(k) ? k : String(CHAINS.find(c => c.short === k.toLowerCase())?.id ?? ''), url])
      : Object.entries(v && typeof v === 'object' ? v : {})
    return Object.fromEntries(pairs.filter(([k, url]) => /^\d+$/.test(k) && typeof url === 'string' && /^https?:\/\/\S+$/.test(url)))
  }
  return { apiKey: typeof raw?.apiKey === 'string' ? raw.apiKey : '', rpc: byChain(raw?.rpc), service: byChain(raw?.service) }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
export function chainOf(key: string | number): Chain | undefined {
  const k = String(key).toLowerCase()
  const c = CHAINS.find(c => String(c.id) === k || c.short.toLowerCase() === k || slug(c.name) === slug(k) || slug(c.name.split(' ')[0]) === slug(k))
  const id = c?.id ?? (/^\d+$/.test(k) ? Number(k) : undefined)
  if (id === undefined) return undefined
  const rpcs = config.rpc[id] ? [config.rpc[id]] : c?.rpcs
  if (!rpcs?.length) return undefined
  return { ...(c ?? { id, name: `Chain ${id}`, short: String(id), symbol: 'ETH', explorer: '' }), rpcs }
}
export const chainName = (id: number) => chainOf(id)?.name ?? `Chain ${id}`

const clients = new Map<string, PublicClient>()
export function client(chainId: number): PublicClient {
  const c = chainOf(chainId)
  if (!c) throw new Error(`No RPC for chain ${chainId}; add one in Settings`)
  const key = `${chainId}|${c.rpcs}`
  // No JSON-RPC batching: free RPCs cap or mangle batches, and HTTP/2 makes single calls cheap.
  const transports = c.rpcs.map(u => http(u, { retryCount: 1, timeout: 15_000 }))
  if (!clients.has(key)) clients.set(key, createPublicClient({ chain: chainId === 1 ? mainnet : undefined, transport: fallback(transports) }) as PublicClient)
  return clients.get(key)!
}

// ---------------------------------------------------------------- parsing

const ADDR = /0x[0-9a-fA-F]{40}/
const isName = (s: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/i.test(s)

/** Targets: `eth:0xSafe`, `42161:0xSafe`, Safe{Wallet} URLs, or `0xSafe eth arb1 base 252` (one address, many chains). */
export function parseTargets(text: string): { targets: Target[]; errors: string[] } {
  const targets: Target[] = [], errors: string[] = [], seen = new Set<string>()
  const add = (chain: string, addr: string, line: string) => {
    const c = chainOf(chain)
    if (!c) return errors.push(`Unknown chain "${chain}" in: ${line}`)
    const key = `${c.id}:${addr.toLowerCase()}`
    if (!seen.has(key)) seen.add(key), targets.push({ chainId: c.id, safe: getAddress(addr) })
  }
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim()
    if (!line) continue
    const pairs = [...line.matchAll(/([a-z0-9-]+):(0x[0-9a-fA-F]{40})/gi)]
    if (pairs.length) { for (const m of pairs) add(m[1], m[2], line); continue }
    const tokens = line.split(/[\s,]+/).filter(Boolean)
    const addrs = tokens.filter(t => ADDR.test(t) && t.length === 42)
    const chains = tokens.filter(t => !addrs.includes(t))
    if (addrs.length !== 1 || !chains.length) { errors.push(`Expected "chain:0xSafe" or "0xSafe chain1 chain2…" in: ${line}`); continue }
    for (const c of chains) add(c, addrs[0], line)
  }
  return { targets, errors }
}

/** Proposers to make every Safe's (with the label each gets), and ones to take off every Safe. */
export type ProposerChanges = { add: { delegate: Address; label: string }[]; remove: Address[] }

/**
 * A proposers link's path, after the #: each Safe with the chains it's on, then the changes to make,
 * "proposers/eth,base:0xSafe/eth:0xOther/+0xNew:Its%20label/-0xOld".
 */
export function proposersPath(targets: Target[], changes: ProposerChanges = { add: [], remove: [] }): string {
  const chains = new Map<Address, string[]>()
  for (const t of targets) chains.set(t.safe, [...(chains.get(t.safe) ?? []), chainOf(t.chainId)?.short ?? String(t.chainId)])
  return `proposers/${[
    ...[...chains].map(([safe, c]) => `${c.join(',')}:${safe}`),
    ...changes.add.map(a => `+${a.delegate}${a.label ? `:${encodeURIComponent(a.label)}` : ''}`),
    ...changes.remove.map(d => `-${d}`),
  ].join('/')}`
}
export function parseProposersPath(path: string): { targets: Target[]; changes: ProposerChanges; errors: string[] } {
  const targets: Target[] = [], changes: ProposerChanges = { add: [], remove: [] }, errors: string[] = []
  const decode = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }
  for (const part of path.replace(/^proposers\/?/, '').split('/').filter(Boolean)) {
    const c = part.match(/^([+-])(0x[0-9a-fA-F]{40})(?::(.*))?$/)
    if (c) {
      const delegate = getAddress(c[2].toLowerCase())
      if ([...changes.add.map(a => a.delegate), ...changes.remove].includes(delegate)) continue
      if (c[1] === '+') changes.add.push({ delegate, label: decode(c[3] ?? '').trim().slice(0, 50) })
      else changes.remove.push(delegate)
      continue
    }
    const m = part.match(/^([a-z0-9,-]+):(0x[0-9a-fA-F]{40})$/i)
    if (!m) { errors.push(`Expected "chain,chain:0xSafe", not "${part}"`); continue }
    const safe = getAddress(m[2].toLowerCase())
    for (const name of m[1].split(',').filter(Boolean)) {
      const c = chainOf(name)
      if (!c) errors.push(`Unknown chain "${name}"`)
      else if (!targets.some(t => t.chainId === c.id && t.safe === safe)) targets.push({ chainId: c.id, safe })
    }
  }
  if (!targets.length && !errors.length) errors.push('No Safes in this link')
  return { targets, changes, errors }
}

export type Action =
  | { kind: 'swap'; old: string; new: string }
  | { kind: 'add'; owner: string }
  | { kind: 'remove'; owner: string }
  | { kind: 'threshold'; n: number }
  | { kind: 'call'; to: string; value: bigint; data?: string; fn?: AbiFunction; args?: string[] }
  // Make the Safe have exactly these owners and this threshold; `replace` says which removal pairs with which addition.
  | { kind: 'sync'; owners: string[]; threshold: number; replace: [string, string][] }

/** Splits on whitespace, keeping [..] / (..) groups and "quoted strings" together. */
function tokenize(line: string): string[] {
  const out: string[] = []
  let cur = '', depth = 0, quote = false
  for (const ch of line) {
    if (ch === '"') quote = !quote
    if (!quote && (ch === '[' || ch === '(')) depth++
    if (!quote && (ch === ']' || ch === ')')) depth--
    if (/\s/.test(ch) && !depth && !quote) { if (cur) out.push(cur); cur = '' } else cur += ch
  }
  if (cur) out.push(cur)
  return out
}

/**
 * One action per line:
 *   swap OLD NEW   (or OLD -> NEW)   add OWNER   remove OWNER   threshold N
 *   TO [value=WEI|1.5ether] 0xCALLDATA      TO [value=…] fn(type,…) arg …
 * TO / addresses may be 0x…, name.eth, or `self` (the target Safe). Raw calldata may contain {self}.
 * A Safe Transaction Builder JSON file can be pasted instead.
 */
export function parseActions(text: string): { actions: Action[]; errors: string[] } {
  const actions: Action[] = [], errors: string[] = []
  if (text.trim().startsWith('{')) {
    try { return parseActions(linesFromTxBuilder(JSON.parse(text))) } catch (e) { return { actions, errors: [`Transaction Builder JSON: ${msg(e)}`] } }
  }
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim()
    if (!line) continue
    try {
      const arrow = line.match(/^(\S+)\s*->\s*(\S+)$/)
      const t = tokenize(line), kw = t[0].toLowerCase()
      if (arrow) actions.push({ kind: 'swap', old: arrow[1], new: arrow[2] })
      else if (kw === 'swap' && t.length === 3) actions.push({ kind: 'swap', old: t[1], new: t[2] })
      else if (kw === 'add' && t.length === 2) actions.push({ kind: 'add', owner: t[1] })
      else if (kw === 'remove' && t.length === 2) actions.push({ kind: 'remove', owner: t[1] })
      else if (kw === 'threshold' && t.length === 2 && /^\d+$/.test(t[1])) actions.push({ kind: 'threshold', n: Number(t[1]) })
      else {
        let [to, ...rest] = t, value = 0n
        if (rest[0]?.startsWith('value=')) {
          const v = rest.shift()!.slice(6)
          value = /ether$|eth$/i.test(v) ? parseEther(v.replace(/ether$|eth$/i, '')) : BigInt(v)
        }
        if (!(to === 'self' || isAddress(to) || isName(to))) throw new Error(`"${to}" is not an address, name.eth or self`)
        if (!rest.length) actions.push({ kind: 'call', to, value, data: '0x' })
        else if (rest[0].startsWith('0x') && rest.length === 1) {
          if (!/^0x([0-9a-fA-F]|\{self\})*$/.test(rest[0])) throw new Error('calldata must be hex (may contain {self})')
          actions.push({ kind: 'call', to, value, data: rest[0] })
        } else {
          const fn = parseAbiItem(`function ${rest[0]}`) as AbiFunction
          if (fn.inputs.length !== rest.length - 1) throw new Error(`${fn.name} takes ${fn.inputs.length} arguments, got ${rest.length - 1}`)
          actions.push({ kind: 'call', to, value, fn, args: rest.slice(1) })
        }
      }
    } catch (e) { errors.push(`${msg(e)} — in: ${line}`) }
  }
  return { actions, errors }
}

/** Transaction Builder JSON → action lines, through the same conversion as a queued Safe transaction. */
export function linesFromTxBuilder(j: any): string {
  if (!Array.isArray(j.transactions)) throw new Error('missing transactions[]')
  const src: string | undefined = j.meta?.createdFromSafeAddress
  return j.transactions.map((t: any, n: number) => {
    let data: string = t.data && t.data !== '0x' ? t.data : '0x'
    if (t.contractMethod) {
      const fn = { type: 'function', name: t.contractMethod.name, inputs: t.contractMethod.inputs, outputs: [], stateMutability: 'nonpayable' } as AbiFunction
      const encode = () => encodeFunctionData({ abi: [fn], args: fn.inputs.map(i => coerce(i.type, t.contractInputsValues?.[i.name!] ?? '', getAddress)) })
      if (data === '0x') data = encode()
      // The method and its values are what someone reading the file sees, and data is what's signed: with both, they
      // must be the same call. A method this can't encode leaves the data as it is, which Review decodes.
      else if (t.contractInputsValues || !fn.inputs?.length) {
        let named: string | undefined
        try { named = encode() } catch { /* the data stands */ }
        if (named && named.toLowerCase() !== data.toLowerCase())
          throw new Error(`Call ${n + 1}'s data isn't ${fn.name} with its contractInputsValues: the file doesn't say what it does`)
      }
    }
    return replicateLine({ to: t.to, value: String(t.value || 0), data, operation: 0 }, src)
  }).join('\n')
}

/** Replace a Safe's own address inside hex calldata with {self} so the payload can be replicated. */
export const withSelf = (data: string, safe?: string) => safe ? data.replace(new RegExp(safe.replace(/^0x/i, ''), 'ig'), '{self}') : data

/**
 * One call made by `source` → an action line any Safe can run. Owner changes on the source itself become
 * swap/add/remove/threshold, so prevOwner is rebuilt per target; the source's own address becomes self.
 * A DELEGATECALL can't be carried by a plain call line, so it is refused.
 */
function replicateLine(c: { to: string; value: bigint | string; data: string; operation: number }, source?: string): string {
  if (c.operation !== 0) throw new Error('Source contains a DELEGATECALL; it cannot be replicated safely, so build it manually')
  if (source && same(c.to, source) && !BigInt(c.value) && c.data && c.data !== '0x') {
    try {
      const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: c.data as Hex }) as { functionName: string; args: readonly any[] }
      if (functionName === 'swapOwner') return `swap ${args[1]} ${args[2]}`
      if (functionName === 'addOwnerWithThreshold') return `add ${args[0]}\nthreshold ${args[1]}`
      if (functionName === 'removeOwner') return `remove ${args[1]}\nthreshold ${args[2]}`
      if (functionName === 'changeThreshold') return `threshold ${args[0]}`
    } catch {}
  }
  const to = source && same(c.to, source) ? 'self' : c.to
  return [to, BigInt(c.value) ? `value=${c.value}` : '', c.data && c.data !== '0x' ? withSelf(c.data, source) : ''].filter(Boolean).join(' ')
}

/** A queued Safe transaction (as returned by the Transaction Service) → action lines. */
export function linesFromTx(t: { safe: string; to: string; value: string; data: string | null; operation: number }): string {
  const data = (t.data ?? '0x') as Hex
  if (t.operation === 1 && MULTISEND_SET.has(t.to.toLowerCase())) return unpackMultiSend(data).map(c => replicateLine(c, t.safe)).join('\n')
  return replicateLine({ to: t.to, value: t.value, data, operation: t.operation }, t.safe)
}

/**
 * One Safe transaction as Transaction Builder JSON, its calls exactly as they are. A link doesn't carry the source its
 * batch was made from, so Edit starts from this: read back, it gives the same action lines. `self` says the Safe's own
 * address in its calls means "this Safe", whichever Safe repeats them; without it the address stays as written.
 */
export function txBuilderFrom(tx: Tx, name = '', self = true): string {
  const calls = tx.operation === 1 && MULTISEND_SET.has(tx.to.toLowerCase()) ? unpackMultiSend(tx.data)
    : [{ to: tx.to, value: BigInt(tx.value), data: tx.data, operation: tx.operation as number }]
  if (calls.some(c => c.operation !== 0)) throw new Error("A DELEGATECALL can't be written as Transaction Builder JSON")
  return JSON.stringify({
    version: '1.0', chainId: String(tx.chainId), meta: { name, ...(self ? { createdFromSafeAddress: tx.safe } : {}) },
    transactions: calls.map(c => ({ to: c.to, value: c.value.toString(), data: c.data })),
  })
}

/** ENS names are resolved once, on Ethereum, when preparing; the batch stores addresses only. */
export async function resolveNames(actions: Action[]): Promise<Record<string, Address>> {
  const names = new Set<string>()
  for (const a of actions) {
    for (const v of a.kind === 'swap' ? [a.old, a.new] : a.kind === 'add' || a.kind === 'remove' ? [a.owner] : a.kind === 'call' ? [a.to, ...(a.args ?? [])] : a.kind === 'sync' ? [...a.owners, ...a.replace.flat()] : [])
      if (isName(v)) names.add(v.toLowerCase())
  }
  const out: Record<string, Address> = {}
  await Promise.all([...names].map(async n => {
    const a = await client(1).getEnsAddress({ name: normalize(n) })
    if (!a) throw new Error(`${n} does not resolve`)
    out[n] = a
  }))
  return out
}

// ---------------------------------------------------------------- building

export type SafeState = { version: string; owners: Address[]; threshold: number; nonce: number }

// A chain with no block for this long has stopped, or its RPC has: what it says about a Safe is an old snapshot, not
// the Safe's state. Hours, because a quiet chain that makes blocks only for transactions goes minutes without one.
export const STALE_MS = 6 * 3_600_000
/** "No block for 112 days", when the chain's newest block (its time, in ms) is too old to trust what was read with it. */
export function staleness(blockTime: number, now = Date.now()): string | undefined {
  const hours = Math.floor((now - blockTime) / 3_600_000)
  if (now - blockTime <= STALE_MS) return undefined
  return `No block for ${hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`}`
}
export const isStale = (error?: string) => !!error?.startsWith('No block for ')

/** A Safe as its chain has it now: a chain that has stopped making blocks is an error, not a Safe. */
export async function readSafe(chainId: number, safe: Address): Promise<SafeState> {
  const c = client(chainId)
  const read = (functionName: any) => c.readContract({ address: safe, abi: SAFE_ABI, functionName }) as Promise<any>
  const code = await c.getCode({ address: safe })
  if (!code || code === '0x') throw new Error('No contract at this address')
  const [version, owners, threshold, nonce, head] = await Promise.all([read('VERSION'), read('getOwners'), read('getThreshold'), read('nonce'), c.getBlock()])
  const stale = staleness(Number(head.timestamp) * 1000)
  if (stale) throw new Error(stale)
  return { version, owners, threshold: Number(threshold), nonce: Number(nonce) }
}

// Each execTransaction emits one of these and uses the next nonce. txHash is the safeTxHash: indexed in some Safe
// versions, in the data in others.
const EXECUTION_TOPICS = ['ExecutionSuccess(bytes32,uint256)', 'ExecutionFailure(bytes32,uint256)'].map(e => keccak256(toHex(e)))
const loggedHash = (l: { topics: readonly Hex[]; data: Hex }) => (l.topics[1] ?? slice(l.data, 0, 32)) as Hex

type Receipt = { status: 'success' | 'reverted'; logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[] }
/**
 * What an execution's receipt says the Safe did with `hash`: only the Safe's own ExecutionSuccess (or ExecutionFailure)
 * for that hash tells. A successful outer transaction without either is 'unknown', not executed.
 */
export function executionOutcome(rc: Receipt, safe: Address, hash: Hex): 'success' | 'failure' | 'unknown' {
  if (rc.status !== 'success') return 'failure'
  const mine = rc.logs.filter(l => isExecutionLog(l, safe) && same(loggedHash(l), hash)), ok = mine.filter(l => l.topics[0] === EXECUTION_TOPICS[0]).length
  // Both kinds for one hash in one transaction can't come from a single execution: it can't tell.
  return !mine.length || (ok && ok < mine.length) ? 'unknown' : ok ? 'success' : 'failure'
}
/** An ExecutionSuccess or ExecutionFailure from the Safe's own address, in the shape its versions emit (hash indexed or not). */
const isExecutionLog = (l: { address: string; topics: readonly Hex[]; data: Hex; removed?: boolean }, safe: Address) =>
  !l.removed && same(l.address, safe) && EXECUTION_TOPICS.includes(l.topics[0]) && (l.topics.length === 2 ? size(l.data) === 32 : l.topics.length === 1 && size(l.data) === 64)

/**
 * What used a nonce: the safeTxHash, whether the Safe reports it succeeded (ExecutionSuccess) or failed
 * (ExecutionFailure), and the transaction that executed it.
 */
export type Executed = { hash: Hex; ok: boolean; tx: Hex }
/**
 * What used `nonce`, from the Safe's own execution events: the newest are read first, back to `since` (ms) at most.
 * Undefined when the chain can't tell, or when the event it lands on shares its transaction with another execution
 * event of this Safe (a nested call can emit one too).
 */
export async function executedAt(chainId: number, safe: Address, nonce: number, since: number): Promise<Executed | undefined> {
  const c = client(chainId), head = await c.getBlockNumber({ cacheTime: 0 }) // not the few-seconds-old cached one
  const now = Number(await c.readContract({ address: safe, abi: SAFE_ABI, functionName: 'nonce', blockNumber: head }))
  type Log = { address: string; topics: Hex[]; data: Hex; transactionHash: Hex; removed?: boolean }
  const found: Log[] = [] // newest first: the one that used `nonce` is the (now - nonce)th
  let to = head, span = 50_000n
  for (let reads = 0; nonce < now && reads < 40; reads++) {
    const from = to >= span ? to - span + 1n : 0n
    let logs: Log[]
    try { logs = await c.request({ method: 'eth_getLogs', params: [{ address: safe, topics: [EXECUTION_TOPICS], fromBlock: toHex(from), toBlock: toHex(to) }] }) as any }
    catch { if (span <= 1_000n) return undefined; span /= 5n; continue } // RPCs cap the range differently
    found.push(...logs.filter(l => isExecutionLog(l, safe)).reverse())
    if (found.length >= now - nonce) {
      const l = found[now - nonce - 1]
      if (found.filter(x => x.transactionHash === l.transactionHash).length > 1) return undefined
      return { hash: loggedHash(l), ok: l.topics[0] === EXECUTION_TOPICS[0], tx: l.transactionHash }
    }
    if (from === 0n || Number((await c.getBlock({ blockNumber: from })).timestamp) * 1000 < since) return undefined
    to = from - 1n
  }
  return undefined
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), ms))])

export type Found = { chainId: number; safe: Address; state?: SafeState; error?: string }

/** Looks for a Safe at `safe` on every chain with an RPC. Chains without it are left out; unreachable ones come back with an error. */
export async function findSafe(safe: Address, timeoutMs = 8000, chainIds?: number[]): Promise<Found[]> {
  const ids = chainIds ?? [...new Set([...CHAINS.map(c => c.id), ...Object.keys(config.rpc).map(Number)])]
  const found = await Promise.all(ids.map(async (chainId): Promise<Found | null> => {
    try { return { chainId, safe, state: await withTimeout(readSafe(chainId, safe), timeoutMs) } } catch (e) { return notHere(e) ? null : { chainId, safe, error: msg(e) } }
  }))
  return found.filter((f): f is Found => !!f)
}
const notHere = (e: unknown) => /No contract|returned no data|reverted|is not a valid|out of gas/i.test(msg(e))

/** Turns actions into calls for one Safe, tracking the owner list as it changes (prevOwner depends on order). */
export function buildCalls(actions: Action[], safe: Address, state: SafeState, names: Record<string, Address>) {
  const addr = (s: string): Address => s === 'self' ? safe : isName(s) ? names[s.toLowerCase()] : getAddress(s)
  let owners = [...state.owners], threshold = state.threshold
  const calls: Call[] = [], notes: string[] = []
  const self = (data: Hex) => calls.push({ to: safe, value: 0n, data })
  const prev = (i: number) => (i === 0 ? SENTINEL : owners[i - 1])
  const idx = (a: Address) => owners.findIndex(o => same(o, a))
  const apply = (a: Action): void => {
    if (a.kind === 'swap') {
      const o = addr(a.old), n = addr(a.new), i = idx(o)
      if (i < 0 && idx(n) >= 0) return void notes.push(`${short(o)} → ${short(n)} already done`)
      if (i < 0) throw new Error(`${short(o)} is not an owner`)
      if (idx(n) >= 0) throw new Error(`${short(n)} is already an owner`)
      self(encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: [prev(i), o, n] }))
      owners[i] = n
    } else if (a.kind === 'add') {
      const n = addr(a.owner)
      if (idx(n) >= 0) return void notes.push(`${short(n)} already an owner`)
      self(encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold', args: [n, BigInt(threshold)] }))
      owners = [n, ...owners]
    } else if (a.kind === 'remove') {
      const o = addr(a.owner), i = idx(o)
      if (i < 0) return void notes.push(`${short(o)} already not an owner`)
      if (owners.length === 1) throw new Error('Cannot remove the last owner')
      threshold = Math.min(threshold, owners.length - 1)
      self(encodeFunctionData({ abi: SAFE_ABI, functionName: 'removeOwner', args: [prev(i), o, BigInt(threshold)] }))
      owners.splice(i, 1)
    } else if (a.kind === 'threshold') {
      if (a.n < 1 || a.n > owners.length) throw new Error(`Threshold ${a.n} is invalid for ${owners.length} owners`)
      if (a.n === threshold) return
      self(encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold', args: [BigInt(a.n)] }))
      threshold = a.n
    } else if (a.kind === 'sync') {
      // Compare this Safe with the target: drift is fixed and a Safe already in sync gets nothing.
      const want = a.owners.map(addr)
      if (!want.length) throw new Error('Keep at least one owner')
      if (new Set(want.map(w => w.toLowerCase())).size !== want.length) throw new Error('The owner list has a duplicate')
      const remove = owners.filter(o => !want.some(w => same(w, o))), add = want.filter(w => idx(w) < 0)
      const pairs: [Address, Address][] = []
      for (const [o, n] of a.replace.map(([o, n]) => [addr(o), addr(n)])) {
        const i = remove.findIndex(r => same(r, o)), j = add.findIndex(x => same(x, n))
        if (i >= 0 && j >= 0) pairs.push([remove.splice(i, 1)[0], add.splice(j, 1)[0]])
      }
      while (remove.length && add.length) pairs.push([remove.shift()!, add.shift()!])
      for (const [o, n] of pairs) apply({ kind: 'swap', old: o, new: n })
      for (const n of add) apply({ kind: 'add', owner: n }) // adds first, so removals never push the threshold above the owner count
      for (const o of remove) apply({ kind: 'remove', owner: o })
      apply({ kind: 'threshold', n: a.threshold })
    } else {
      const to = addr(a.to)
      let data: Hex
      if (a.fn) data = encodeFunctionData({ abi: [a.fn], args: a.fn.inputs.map((inp, i) => coerce(inp.type, a.args![i], addr)) })
      else data = a.data!.replaceAll('{self}', safe.slice(2).toLowerCase()) as Hex
      calls.push({ to, value: a.value, data })
    }
  }
  actions.forEach(apply)
  return { calls, owners, threshold, notes }
}

function coerce(type: string, v: any, addr: (s: string) => Address): any {
  if (type.endsWith(']')) {
    const arr = typeof v === 'string' ? JSON.parse(v.replace(/(?<=[[,\s])(self|0x[0-9a-fA-F]+|[a-z0-9-]+\.eth)(?=[\],\s])/gi, '"$1"')) : v
    return arr.map((x: any) => coerce(type.slice(0, type.lastIndexOf('[')), x, addr))
  }
  const s = typeof v === 'string' ? v.replace(/^"|"$/g, '') : String(v)
  if (type === 'address') return addr(s)
  if (/^u?int/.test(type)) return BigInt(s)
  if (type === 'bool') return s === 'true'
  return s
}

export function packMultiSend(calls: Call[]): Hex {
  const packed = concat(calls.map(c => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, c.to, c.value, BigInt(size(c.data)), c.data])))
  return encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend', args: [packed] })
}

/** The calls in a multiSend, only if every byte is accounted for exactly as MultiSend reads it: anything else throws. */
export function unpackMultiSend(data: Hex): (Call & { operation: number })[] {
  const [packed] = decodeExact(MULTISEND_ABI, data).args as [Hex]
  const out: (Call & { operation: number })[] = [], n = size(packed)
  for (let i = 0; i < n;) {
    if (n - i < 85) throw new Error('Malformed multiSend')
    const operation = Number(hexToBigInt(slice(packed, i, i + 1))), len = hexToBigInt(slice(packed, i + 53, i + 85))
    if (operation > 1 || len > BigInt(n - i - 85)) throw new Error('Malformed multiSend')
    out.push({ operation, to: getAddress(slice(packed, i + 1, i + 21)), value: hexToBigInt(slice(packed, i + 21, i + 53)), data: len ? slice(packed, i + 85, i + 85 + Number(len)) : '0x' })
    i += 85 + Number(len)
  }
  return out
}

/** Decodes calldata only if it is exactly what the ABI encodes for those arguments: no extra, short or odd bytes. */
function decodeExact<const A extends readonly AbiFunction[]>(abi: A, data: Hex) {
  const d = decodeFunctionData({ abi: abi as readonly AbiFunction[], data })
  if (encodeFunctionData({ abi: abi as readonly AbiFunction[], functionName: d.functionName, args: d.args } as any).toLowerCase() !== data.toLowerCase()) throw new Error('Not canonical calldata')
  return d
}

const deployed = new Map<string, Promise<Address>>()
/** First candidate with code on the chain, probed in order and cached per chain. */
function firstDeployed(chainId: number, candidates: Address[]): Promise<Address> {
  const key = `${chainId}|${candidates[0]}`
  if (!deployed.has(key)) deployed.set(key, (async () => {
    for (const a of candidates) {
      const code = await client(chainId).getCode({ address: a })
      if (code && code !== '0x') return a
    }
    throw new Error('No canonical Safe library deployed on this chain')
  })().catch(e => { deployed.delete(key); throw e }))
  return deployed.get(key)!
}

export type Prepared = Target & { state?: SafeState; tx?: Tx; hash?: Hex; owners?: Address[]; threshold?: number; notes: string[]; sim?: Sim; error?: string; skip?: string }
export type Sim = { ok: true; gas: bigint } | { ok: false; error: string; definite: boolean }

/**
 * Reads one Safe, builds its transaction, simulates it and cross-checks the hash on-chain. Never throws.
 * `nonceFor` gets the transaction at the Safe's on-chain nonce and returns the nonce to use (see pickNonce).
 */
export async function prepareTarget(t: Target, actions: Action[], names: Record<string, Address>, nonceFor?: (tx: Tx) => Promise<number>): Promise<Prepared> {
  const p: Prepared = { ...t, notes: [] }
  try {
    const state = p.state = await readSafe(t.chainId, t.safe)
    if (!VERSIONS.includes(state.version)) throw new Error(`Safe ${state.version} is not supported (1.3.0, 1.4.1, 1.5.0)`)
    const b = buildCalls(actions, t.safe, state, names)
    p.notes.push(...b.notes); p.owners = b.owners; p.threshold = b.threshold
    if (!b.calls.length) { p.skip = 'Already in sync'; return p }
    const missing = (await Promise.all(b.calls.filter(c => !same(c.to, t.safe) && c.data !== '0x').map(async c => ((await client(t.chainId).getCode({ address: c.to })) ?? '0x') === '0x' ? c.to : null))).filter(Boolean)
    if (missing.length) throw new Error(`No contract at ${missing.map(a => short(a!)).join(', ')} on this chain`)
    const env = b.calls.length === 1
      ? { to: b.calls[0].to, value: b.calls[0].value, data: b.calls[0].data, operation: 0 as const }
      : { to: await firstDeployed(t.chainId, MULTISEND_CALL_ONLY), value: 0n, data: packMultiSend(b.calls), operation: 1 as const }
    const tx: Tx = { chainId: t.chainId, safe: t.safe, nonce: state.nonce, to: env.to, value: env.value.toString(), data: env.data, operation: env.operation }
    if (nonceFor) tx.nonce = await nonceFor(tx)
    const [onchain, sim] = await Promise.all([onchainHash(tx), simulate(tx)])
    p.tx = tx; p.hash = safeTxHash(tx); p.sim = sim
    if (onchain !== p.hash) throw new Error(`Hash mismatch: local ${p.hash}, on-chain ${onchain}`)
    if (!sim.ok && sim.definite) throw new Error(`Simulation reverted: ${sim.error}`)
  } catch (e) { p.error = msg(e) }
  return p
}

export async function onchainHash(tx: Tx): Promise<Hex> {
  return client(tx.chainId).readContract({ address: tx.safe, abi: SAFE_ABI, functionName: 'getTransactionHash', args: [tx.to, BigInt(tx.value), tx.data, tx.operation, 0n, 0n, 0n, ZERO, ZERO, BigInt(tx.nonce)] })
}

/** Runs the payload from the Safe's own context via simulateAndRevert (no signatures, no state overrides). */
export async function simulate(tx: Tx): Promise<Sim> {
  const c = client(tx.chainId)
  try {
    const accessor = await firstDeployed(tx.chainId, SIMULATE_TX_ACCESSOR)
    const inner = encodeFunctionData({ abi: ACCESSOR_ABI, functionName: 'simulate', args: [tx.to, BigInt(tx.value), tx.data, tx.operation] })
    await c.call({ to: tx.safe, data: encodeFunctionData({ abi: SAFE_ABI, functionName: 'simulateAndRevert', args: [accessor, inner] }) })
    return { ok: false, error: 'simulateAndRevert did not revert', definite: false }
  } catch (e) {
    const d = revertData(e)
    if (!d || size(d) < 64 + 96) return { ok: false, error: `Could not simulate (${short(msg(e), 80)})`, definite: false }
    const [estimate, success, ret] = decodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'bytes' }], slice(d, 64))
    return success ? { ok: true, gas: estimate } : { ok: false, error: revertReason(ret), definite: true }
  }
}

export function revertData(e: any): Hex | undefined {
  for (let x = e; x; x = x.cause) {
    for (const d of [x.data, x.data?.data, x.error?.data]) if (typeof d === 'string' && /^0x[0-9a-f]*$/i.test(d) && d.length > 2) return d as Hex
  }
  return msg(e).match(/0x[0-9a-f]{8,}/i)?.[0] as Hex | undefined
}

export function revertReason(ret: Hex): string {
  if (ret.startsWith('0x08c379a0')) return decodeAbiParameters([{ type: 'string' }], slice(ret, 4))[0] as string
  return ret === '0x' ? 'reverted without reason' : `reverted: ${short(ret, 74)}`
}

// ---------------------------------------------------------------- hashing & signatures

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' }, { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' }, { name: 'gasToken', type: 'address' }, { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const

// Gas/refund fields are always zero: the executor pays gas, nobody gets refunded.
const message = (tx: Tx) => ({ to: tx.to, value: BigInt(tx.value), data: tx.data, operation: tx.operation, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: ZERO, refundReceiver: ZERO, nonce: BigInt(tx.nonce) })
const domain = (tx: Tx) => ({ chainId: tx.chainId, verifyingContract: tx.safe })

export const safeTxHash = (tx: Tx): Hex => hashTypedData({ domain: domain(tx), types: SAFE_TX_TYPES, primaryType: 'SafeTx', message: message(tx) })
/** What a Ledger shows when it cannot clear-sign: compare these with the device screen. */
export const domainHash = (tx: Tx): Hex => hashDomain({ domain: domain(tx), types: { EIP712Domain: [{ name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] } })
export const messageHash = (tx: Tx): Hex => hashStruct({ data: message(tx), primaryType: 'SafeTx', types: SAFE_TX_TYPES })

/** eth_signTypedData_v4 payload (EIP712Domain included; numbers as strings for wallet compatibility). */
export function walletTypedData(tx: Tx): string {
  return JSON.stringify({
    types: { EIP712Domain: [{ name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...SAFE_TX_TYPES },
    domain: domain(tx), primaryType: 'SafeTx',
    message: { ...message(tx), value: tx.value, safeTxGas: '0', baseGas: '0', gasPrice: '0', nonce: String(tx.nonce) },
  })
}

// What an owner signs to add or remove a proposer (a Safe{Wallet} delegate). The Safe service also takes it without a
// chain id (safe-transaction-service #2116, in every release since 5.0), so one signature serves every chain's service.
// totp counts hours: the service takes this hour's and the last one's, so a signature lasts one to two hours.
export const totpNow = () => Math.floor(Date.now() / 3_600_000)
const DELEGATE_TYPES = { Delegate: [{ name: 'delegateAddress', type: 'address' }, { name: 'totp', type: 'uint256' }] } as const
const DELEGATE_DOMAIN = { name: 'Safe Transaction Service', version: '1.0' } as const
export const delegateHash = (delegate: Address, totp: number): Hex =>
  hashTypedData({ domain: DELEGATE_DOMAIN, types: DELEGATE_TYPES, primaryType: 'Delegate', message: { delegateAddress: delegate, totp: BigInt(totp) } })
export const delegateTypedData = (delegate: Address, totp: number): string => JSON.stringify({
  types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }], ...DELEGATE_TYPES },
  domain: DELEGATE_DOMAIN, primaryType: 'Delegate', message: { delegateAddress: delegate, totp: String(totp) },
})

/** Some wallets/hardware return v as 0/1; Safe needs 27/28 for ECDSA signatures. */
export function normalizeSig(sig: Hex): Hex {
  if (size(sig) !== 65) throw new Error(`Unexpected signature length ${size(sig)}`)
  const v = parseInt(sig.slice(-2), 16)
  return v < 27 ? (sig.slice(0, -2) + (v + 27).toString(16)) as Hex : sig
}

/**
 * Recovers who produced a Safe signature: ECDSA (v 27/28) or eth_sign (v 31/32).
 * Pre-approved hashes (v 1) and contract signatures (v 0) prove nothing by themselves, so they don't count.
 */
export async function sigOwner(hash: Hex, sig: Hex): Promise<Address | undefined> {
  const v = parseInt(sig.slice(-2), 16)
  if (v === 27 || v === 28) return recoverAddress({ hash, signature: sig })
  if (v === 31 || v === 32) return recoverAddress({ hash: hashMessage({ raw: hash }), signature: (sig.slice(0, -2) + (v - 4).toString(16)) as Hex })
  return undefined
}

/** Safe requires signatures sorted by owner address, ascending. Uses exactly `threshold` of them. */
export function packSigs(sigs: { owner: Address; sig: Hex }[], threshold: number): Hex {
  const sorted = [...sigs].sort((a, b) => (BigInt(a.owner) < BigInt(b.owner) ? -1 : 1)).slice(0, threshold)
  return concat(sorted.map(s => s.sig))
}

export function execData(tx: Tx, sigs: { owner: Address; sig: Hex }[], threshold: number): Hex {
  return encodeFunctionData({ abi: SAFE_ABI, functionName: 'execTransaction', args: [tx.to, BigInt(tx.value), tx.data, tx.operation, 0n, 0n, 0n, ZERO, ZERO, packSigs(sigs, threshold)] })
}

// ---------------------------------------------------------------- batch link

// A link is its batch, deflated, as base64url. What's written now is version 3, in bytes, and as short as the batch
// allows: each distinct payload once, without the Safe's own address (so the same change on 30 Safes costs barely more
// than on one), a MultiSend as its calls, and each ABI word without its zero padding. Versions 1 and 2 were JSON and
// still open: 1 an ordinary link, 2 a link or on-chain batch with its mode in `m`. A link whose version or mode isn't
// known is refused, never read as something else.
type Packed = { v: 1 | 2; m?: Batch['signing']; title: string; created: number; labels: Record<string, string>; src: unknown; p: [string, string, string, number][]; t: [number, string, number, number][] }

/** Anything in a link bigger than this, as text or inflated, isn't something Safe Sync made. */
export const MAX_LINK = 1 << 20
/** The most calldata a link's payloads, and then its transactions, may come to once their padding is back. */
const MAX_DATA = 4 << 20

/** Bytes → deflate → base64url: what goes after a link's #. */
async function deflate(bytes: Uint8Array): Promise<string> {
  return base64url(new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()))
}
/** JSON → deflate → base64url: how versions 1 and 2 were written, and signatures once were. */
export const pack = (json: string): Promise<string> => deflate(new TextEncoder().encode(json))

export function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
/** The reverse of pack. */
export const unpack = async (s: string): Promise<string> => new TextDecoder().decode(await inflate(s))
/** The reverse of deflate, refusing to inflate past MAX_LINK. */
async function inflate(s: string): Promise<Uint8Array> {
  if (s.length > MAX_LINK || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('Not a Safe Sync link')
  const bin = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const reader = new Blob([bin]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const parts: Uint8Array[] = []
  for (let total = 0; ;) {
    const { done, value } = await reader.read()
    if (done) break
    if ((total += value.length) > MAX_LINK) { await reader.cancel(); throw new Error('Too long') }
    parts.push(value)
  }
  return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer())
}

// Version 3, in order (whole numbers are varints, 7 bits a byte, low bits first; text carries its length in bytes):
//   3, the mode (0 Safe service, 1 link, 2 on-chain), the title, when it was made, the labels (address, name),
//   the draft as JSON (empty: none), the payloads, then each transaction: chain, Safe, nonce, which payload.
// A payload: flags (1 DELEGATECALL, 2 to the Safe itself, 4 a MultiSend as its calls), its target unless that's the
// Safe, its value, its calldata, and where in that calldata the Safe's own address goes back.
// Calldata: a selector and whole ABI words go word by word, each as how many zero bytes lead it (or, from 0x40, trail
// it) and then the rest; anything else as it is. A MultiSend is each call's operation, target, value and calldata.
type Writer = ReturnType<typeof writer>
type Reader = ReturnType<typeof reader>
function writer() {
  const out: number[] = []
  const w = {
    u8: (n: number) => void out.push(n),
    int: (n: number) => {
      if (!Number.isSafeInteger(n) || n < 0) throw new Error('Bad number')
      do { const low = n % 128; n = Math.floor(n / 128); out.push(n ? low | 128 : low) } while (n)
    },
    bytes: (b: Uint8Array) => { for (const x of b) out.push(x) },
    text: (s: string) => { const b = new TextEncoder().encode(s); w.int(b.length); w.bytes(b) },
    /** A uint256 as its length and its bytes, without leading zeros. */
    num: (v: bigint) => {
      const h = v.toString(16), b = v ? hexToBytes(`0x${h.length % 2 ? '0' : ''}${h}`) : new Uint8Array()
      if (v < 0n || b.length > 32) throw new Error('Bad number')
      out.push(b.length); w.bytes(b)
    },
    done: () => Uint8Array.from(out),
  }
  return w
}
function reader(b: Uint8Array) {
  let at = 0
  const take = (n: number) => {
    if (!Number.isSafeInteger(n) || n < 0 || n > b.length - at) throw new Error('Cut off')
    return b.subarray(at, (at += n))
  }
  const r = {
    take, u8: () => take(1)[0],
    int: () => {
      for (let v = 0, unit = 1, i = 0; i < 8; i++, unit *= 128) {
        const x = take(1)[0]
        v += (x & 127) * unit
        if (x < 128) { if (!Number.isSafeInteger(v)) break; return v }
      }
      throw new Error('Bad number')
    },
    text: () => new TextDecoder('utf-8', { fatal: true }).decode(take(r.int())),
    num: () => { const n = take(1)[0]; if (n > 32) throw new Error('Bad number'); return big(take(n)) },
    end: () => at === b.length,
  }
  return r
}
const big = (b: Uint8Array) => (b.length ? hexToBigInt(bytesToHex(b)) : 0n)
const word = (v: bigint) => hexToBytes(toHex(v, { size: 32 }))
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])
/** Room left for calldata being rebuilt: checked before anything that size is made. */
type Room = { left: number }
const spend = (room: Room, n: number) => { if (!((room.left -= n) >= 0)) throw new Error('Too long') }

function putData(w: Writer, d: Uint8Array) {
  const words = (d.length - 4) / 32
  if (words < 1 || !Number.isInteger(words)) { w.int(d.length * 2); return w.bytes(d) }
  w.int(words * 2 + 1); w.bytes(d.subarray(0, 4))
  for (let i = 4; i < d.length; i += 32) {
    const x = d.subarray(i, i + 32)
    let lead = 0, trail = 0
    while (lead < 32 && !x[lead]) lead++
    while (trail < 32 - lead && !x[31 - trail]) trail++
    if (trail > lead) { w.u8(0x40 | trail); w.bytes(x.subarray(0, 32 - trail)) } else { w.u8(lead); w.bytes(x.subarray(lead)) }
  }
}
function getData(r: Reader, room: Room): Uint8Array {
  const head = r.int(), n = Math.floor(head / 2)
  if (head % 2 === 0) { spend(room, n); return r.take(n) }
  spend(room, 4 + 32 * n)
  const d = new Uint8Array(4 + 32 * n)
  d.set(r.take(4))
  for (let i = 4; i < d.length; i += 32) {
    const c = r.u8()
    if (c <= 32) d.set(r.take(32 - c), i + c)
    else if (c > 0x40 && c < 0x60) d.set(r.take(32 - (c & 31)), i)
    else throw new Error('Bad calldata')
  }
  return d
}

type Inner = { op: number; to: Uint8Array; value: bigint; data: Uint8Array }
const MULTISEND = [0x8d, 0x80, 0xff, 0x0a] // multiSend(bytes)
/** multiSend(bytes) calldata as its calls, only when these are exactly the bytes those calls encode to. */
function splitMultiSend(d: Uint8Array): Inner[] | undefined {
  if (d.length < 68 || MULTISEND.some((x, i) => d[i] !== x) || big(d.subarray(4, 36)) !== 32n) return
  const len = big(d.subarray(36, 68))
  if (len > BigInt(d.length)) return
  const n = Number(len), packed = d.subarray(68, 68 + n), calls: Inner[] = []
  if (d.length !== 68 + Math.ceil(n / 32) * 32 || d.subarray(68 + n).some(x => x)) return
  for (let i = 0; i < n;) {
    if (n - i < 85) return
    const size = big(packed.subarray(i + 53, i + 85))
    if (packed[i] > 1 || size > BigInt(n - i - 85)) return
    calls.push({ op: packed[i], to: packed.subarray(i + 1, i + 21), value: big(packed.subarray(i + 21, i + 53)), data: packed.subarray(i + 85, i + 85 + Number(size)) })
    i += 85 + Number(size)
  }
  return calls
}
function joinMultiSend(calls: Inner[]): Uint8Array {
  const n = calls.reduce((sum, c) => sum + 85 + c.data.length, 0), d = new Uint8Array(68 + Math.ceil(n / 32) * 32)
  d.set(MULTISEND); d[35] = 32; d.set(word(BigInt(n)), 36)
  let i = 68
  for (const c of calls) {
    d[i] = c.op; d.set(c.to, i + 1); d.set(word(c.value), i + 21); d.set(word(BigInt(c.data.length)), i + 53); d.set(c.data, i + 85)
    i += 85 + c.data.length
  }
  return d
}

/** One distinct payload. `data` has zeros where the Safe's own address goes, at each offset in `at`. */
type Payload = { self: boolean; to: Uint8Array; value: bigint; op: 0 | 1; data: Uint8Array; at: number[] }
function putPayload(w: Writer, p: Payload, calls?: Inner[]) {
  w.u8(p.op | (p.self ? 2 : 0) | (calls ? 4 : 0))
  if (!p.self) w.bytes(p.to)
  w.num(p.value)
  if (calls) { w.int(calls.length); for (const c of calls) { w.u8(c.op); w.bytes(c.to); w.num(c.value); putData(w, c.data) } }
  else putData(w, p.data)
  w.int(p.at.length)
  p.at.forEach((o, i) => w.int(o - (i ? p.at[i - 1] : 0)))
}
function getPayload(r: Reader, room: Room): Payload {
  const flags = r.u8()
  if (flags > 7) throw new Error('Bad payload')
  const self = !!(flags & 2), to = self ? new Uint8Array() : r.take(20), value = r.num()
  let data: Uint8Array
  if (flags & 4) {
    const calls: Inner[] = []
    for (let n = r.int(); n > 0; n--) {
      const op = r.u8()
      if (op > 1) throw new Error('Bad operation')
      calls.push({ op, to: r.take(20), value: r.num(), data: getData(r, room) })
    }
    spend(room, 100 + 85 * calls.length)
    data = joinMultiSend(calls)
  } else data = getData(r, room)
  const at: number[] = []
  for (let n = r.int(), o = 0; n > 0; n--) {
    if ((o += r.int()) > data.length - 20) throw new Error('Bad payload')
    at.push(o)
  }
  return { self, to, value, op: (flags & 1) as 0 | 1, data, at }
}
/** The shortest way these bytes go in a link, kept only if reading it gives back exactly them. */
function payloadBytes(p: Payload): Uint8Array {
  const calls = splitMultiSend(p.data)
  for (const form of calls ? [calls, undefined] : [undefined]) {
    const w = writer()
    putPayload(w, p, form)
    const bytes = w.done(), r = reader(bytes)
    try { if (sameBytes(getPayload(r, { left: MAX_DATA }).data, p.data) && r.end()) return bytes } catch { /* The plain form follows. */ }
  }
  throw new Error("This calldata is too long for a link")
}

export async function encodeBatch(b: Batch): Promise<string> {
  const w = writer(), payloads: Uint8Array[] = [], keys: string[] = []
  w.u8(3); w.u8(SIGNINGS.indexOf(signingOf(b)))
  w.text(b.title); w.int(b.created)
  const labels = Object.entries(b.labels)
  w.int(labels.length)
  for (const [a, name] of labels) {
    if (!isAddress(a, { strict: false })) throw new Error('Bad label')
    w.bytes(hexToBytes(a)); w.text(name)
  }
  w.text(b.src == null ? '' : JSON.stringify(b.src))
  const rows = b.txs.map(tx => {
    const safe = hexToBytes(tx.safe), data = hexToBytes(tx.data), at: number[] = []
    // The Safe's own address, wherever it is in the calldata, stays out of the payload: every Safe shares one.
    scan: for (let i = 0; i + 20 <= data.length; i++) {
      for (let k = 0; k < 20; k++) if (data[i + k] !== safe[k]) continue scan
      at.push(i); data.fill(0, i, i + 20); i += 19
    }
    const p: Payload = { self: same(tx.to, tx.safe), to: hexToBytes(tx.to), value: BigInt(tx.value), op: tx.operation, data, at }
    const key = [p.self ? 'self' : tx.to.toLowerCase(), p.value, p.op, bytesToHex(data), at].join(' ')
    let i = keys.indexOf(key)
    if (i < 0) i = keys.push(key) - 1, payloads.push(payloadBytes(p))
    return { tx, safe, i }
  })
  w.int(payloads.length); payloads.forEach(w.bytes)
  w.int(rows.length)
  for (const { tx, safe, i } of rows) { w.int(tx.chainId); w.bytes(safe); w.int(tx.nonce); w.int(i) }
  return deflate(w.done())
}

function readBatch(bytes: Uint8Array): Batch {
  const r = reader(bytes)
  r.u8()
  // Unknown modes fail closed: never fall back to the Safe service for a batch meant to stay off it.
  const mode = SIGNINGS[r.u8()]
  if (!mode) throw new Error('Unsupported signing mode')
  const title = r.text(), created = r.int(), labels: Record<string, string> = {}
  for (let n = r.int(); n > 0; n--) { const a = bytesToHex(r.take(20)); labels[a] = r.text() }
  const src = r.text(), payloads: Payload[] = [], txs: Tx[] = []
  const room = { left: MAX_DATA }, rebuilt = { left: MAX_DATA }
  for (let n = r.int(); n > 0; n--) payloads.push(getPayload(r, room))
  for (let n = r.int(); n > 0; n--) {
    const chainId = r.int(), own = r.take(20), nonce = r.int(), p = payloads[r.int()]
    if (!p) throw new Error('Bad payload')
    spend(rebuilt, p.data.length)
    const safe = getAddress(bytesToHex(own)), data = p.data.slice()
    for (const o of p.at) data.set(own, o)
    txs.push({ chainId, safe, nonce, to: p.self ? safe : getAddress(bytesToHex(p.to)), value: p.value.toString(), data: bytesToHex(data), operation: p.op })
  }
  if (!r.end()) throw new Error('Not a Safe Sync link')
  return { title, created, labels, src: src ? JSON.parse(src) : null, txs, ...(mode === 'service' ? {} : { signing: mode }) }
}

export async function decodeBatch(s: string): Promise<Batch> {
  const bytes = await inflate(s)
  if (bytes[0] === 3) return readBatch(bytes)
  if (bytes[0] !== 0x7b) throw new Error('Unsupported batch version') // versions 1 and 2 are JSON: {
  const j: Packed = JSON.parse(new TextDecoder().decode(bytes))
  if (j.v !== 1 && j.v !== 2) throw new Error('Unsupported batch version')
  // Unknown modes fail closed: never fall back to the Safe service for a batch meant to stay off it.
  if (j.v === 2 && j.m !== 'link' && j.m !== 'onchain') throw new Error('Unsupported signing mode')
  const txs = j.t.map(([chainId, safe, nonce, i]): Tx => {
    const [to, value, data, operation] = j.p[i], sa = getAddress(safe)
    if (operation !== 0 && operation !== 1) throw new Error('Bad operation')
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(nonce) || !Number.isSafeInteger(chainId)) throw new Error('Bad number')
    const d = data.replaceAll('{self}', sa.slice(2).toLowerCase())
    if (!/^0x([0-9a-f]{2})*$/i.test(d)) throw new Error('Bad calldata')
    return { chainId, safe: sa, nonce, to: to === 'self' ? sa : getAddress(to), value, data: d as Hex, operation }
  })
  return { title: String(j.title ?? ''), created: Number(j.created), labels: j.labels ?? {}, src: j.src ?? null, txs, ...(j.v === 2 ? { signing: j.m } : {}) }
}

/**
 * The batch's full identity: its safeTxHashes in order, and for a link or on-chain batch its mode too. Signatures merge
 * only into the same identity. An ordinary link's is unchanged, so its fingerprint is too.
 */
export const batchKey = (b: Batch): Hex => keccak256(toHex(`${b.signing ? `${b.signing}:` : ''}${b.txs.map(safeTxHash).join('')}`))
/** Short fingerprint of exactly what will be signed, and how — compare it out of band. */
export const batchId = (b: Batch) => batchKey(b).slice(2, 10).replace(/(.{4})/, '$1-')

// ---------------------------------------------------------------- review

/** One argument of a decoded call: its ABI parameter (name, type, tuple components) and its exact value as decoded. */
export type Arg = { name: string; param: AbiParameter; value: unknown }
/**
 * One call, decoded from its exact bytes only by `explain` (the called contract's verified ABI), and `from` says where
 * that ABI came from. A call to the Safe itself is no exception: owner changes included, it is decoded, or not, exactly
 * as the same bytes to any other contract would be. `target` is 'self' for a call to the Safe (its address is the
 * transaction's `safe`, which is what `explain` is asked about); that label is all that differs. `raw`: not decoded, so
 * only its selector, target and bytes say what it is, and `look` says why.
 */
export type Step = { target: Address | 'self'; op: number; value: bigint; data: Hex; fn: string; args: Arg[]; raw?: Hex; from?: Origin; look?: Look }
/** What a contract's call does, as far as is known here now (see verified.ts): pure, it looks nothing up. */
export type Explainer = (to: Address, data: Hex) => Explained

const argsOf = (fn: AbiFunction, values: readonly unknown[]): Arg[] => fn.inputs.map((param, i) => ({ name: param.name || `arg${i}`, param, value: values[i] }))
const NOT_LOOKED_UP: Look = { state: 'idle', why: 'Not looked up on Sourcify yet' }

/**
 * Human-readable steps for one transaction (a known MultiSend is unpacked, exactly or not at all). Every call with
 * calldata, the Safe's own included, is decoded only through `explain`; without it none is.
 */
export function describe(tx: Pick<Tx, 'to' | 'value' | 'data' | 'operation' | 'safe'>, explain?: Explainer): Step[] {
  const step = (to: Address, value: bigint, data: Hex, op: number): Step => {
    const at = { target: same(to, tx.safe) ? 'self' as const : to, op, value, data }
    if (data === '0x') return { ...at, fn: value ? 'send native' : '(empty call)', args: [] }
    const e = explain?.(to, data) ?? NOT_LOOKED_UP
    return 'fn' in e ? { ...at, fn: e.fn.name, args: argsOf(e.fn, e.args), from: e.from } : { ...at, fn: `unknown ${data.slice(0, 10)}`, args: [], raw: data, look: e }
  }
  if (tx.operation === 1 && MULTISEND_SET.has(tx.to.toLowerCase())) {
    try { return unpackMultiSend(tx.data).map(c => step(c.to, c.value, c.data, c.operation)) } catch {
      // A MultiSend whose bytes don't split cleanly into calls: shown whole, undecoded, never as a partial list.
      return [{ target: tx.to, op: 1, value: BigInt(tx.value), data: tx.data, fn: `unknown ${tx.data.slice(0, 10)}`, args: [], raw: tx.data }]
    }
  }
  return [step(tx.to, BigInt(tx.value), tx.data, tx.operation)]
}

/** A transaction queued for a Safe: where, and (when the service was asked) what it does and which owners signed it. */
export type Queued = { nonce: number; safeTxHash: Hex; to?: Address; value?: string; data?: Hex; operation?: number; signers?: Address[] }
/** After everything queued, or the safeTxHash of the one queued transaction to replace. */
export type NonceChoice = 'after' | Hex
/**
 * The nonce for `tx` (built at the Safe's on-chain nonce), given what's already queued for the Safe. The same transaction
 * already queued keeps its nonce, so its signatures count. Otherwise nothing is replaced unless chosen: 'after' goes after
 * the last queued transaction, and a queued transaction's hash takes that one's nonce and competes with it, leaving the
 * rest of the queue where it is. A choice that's no longer queued is 'after'.
 */
export function pickNonce(tx: Tx, queue: Queued[], choice: NonceChoice): { nonce: number; same?: true } {
  const pending = queue.filter(q => q.nonce >= tx.nonce)
  const same = pending.find(q => q.safeTxHash.toLowerCase() === safeTxHash({ ...tx, nonce: q.nonce }))
  if (same) return { nonce: same.nonce, same: true }
  const replaced = pending.find(q => q.safeTxHash.toLowerCase() === choice.toLowerCase())
  return { nonce: replaced ? replaced.nonce : pending.length ? Math.max(...pending.map(q => q.nonce)) + 1 : tx.nonce }
}

/** Grouping key: identical payloads up to the Safe's own address. */
export const payloadKey = (tx: Tx) => JSON.stringify([same(tx.to, tx.safe) ? 'self' : tx.to.toLowerCase(), tx.value, withSelf(tx.data, tx.safe).toLowerCase(), tx.operation])

export const short = (s: string, n = 12) => (s.length > n ? `${s.slice(0, Math.ceil(n / 2))}…${s.slice(-(Math.floor(n / 2) - 2))}` : s)
export const msg = (e: any): string => e?.shortMessage ?? e?.details ?? e?.message ?? String(e)
