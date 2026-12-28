// Core logic: parse the proposer's input, build one Safe transaction per target,
// hash/simulate/sign/execute it. No UI and no network state beyond RPC reads.
import { deflateSync } from 'fflate'
import { deflateRaw } from 'pako'
import {
  bytesToHex, concat, createClient, decodeAbiParameters, decodeFunctionData, encodeFunctionData, encodePacked,
  getAddress, getCreate2Address, hashDomain, hashMessage, hashStruct, hashTypedData, fallback, hexToBigInt, hexToBytes, http, isAddress, keccak256,
  parseAbi, parseAbiItem, parseEther, recoverAddress, size, slice, toFunctionSignature, toHex,
  type AbiFunction, type AbiParameter, type Address, type Hex, type PublicActions, type Transport,
} from 'viem'
import { call, estimateGas, getBalance, getBlock, getBlockNumber, getCode, getEnsAddress, getGasPrice, getTransaction, getTransactionReceipt, getChainId, readContract, waitForTransactionReceipt } from 'viem/actions'
import { mainnet } from 'viem/chains'
import { normalize } from 'viem/ens'
import { CHAINS, type Chain } from './chains'
import { compactBatches, isArrayFrame, readCompact } from './compact'
import { parallelEncodings, type EncodingPair } from './linkWorkers'
import {
  checkCount, getData, hex, joinMultiSend, MAX_CALLS, MAX_TXS, putData, reader, sameBytes, spend, splitMultiSend, writer,
  type Inner, type Reader, type Room, type Writer,
} from './linkBytes'
import type { Explained, Look, Origin } from './verified'

export type Call = { to: Address; value: bigint; data: Hex }
export type Tx = { chainId: number; safe: Address; nonce: number; to: Address; value: string; data: Hex; operation: 0 | 1 }
export type Target = { chainId: number; safe: Address }
/**
 * How signers' approvals reach whoever executes: the chain's Safe service, signatures shared in links
 * ('link'), or approveHash on the Safe itself ('onchain'). The last two never contact a Safe service.
 */
export type Signing = 'service' | 'link' | 'onchain'
export const SIGNINGS: readonly Signing[] = ['service', 'link', 'onchain']
export const DEFAULT_DRAFT_SIGNING: Signing = 'link'
/** Fixed batches use the original wire format. An absent signing field always identifies a service batch. */
export type Batch = { title: string; created: number; txs: Tx[]; labels: Record<string, string>; src: unknown; signing?: Exclude<Signing, 'service'> }
export const signingOf = (b: Pick<Batch, 'signing'>): Signing => b.signing ?? 'service'

export const ZERO = '0x0000000000000000000000000000000000000000' as Address
export const SENTINEL = '0x0000000000000000000000000000000000000001' as Address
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
// Runtime code hashes from safe-global/safe-deployments, src/assets/v{1.3.0,1.4.1,1.5.0}/multi_send_call_only.json
// at 908626e65ba37ef518a37a9dcd73c8f3dc3624da. An address alone doesn't establish what a DELEGATECALL will run.
const CALL_ONLY_CODE: Record<Address, Hex> = {
  '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D': '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
  '0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B': '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
  '0x9641d764fc13c8B624c04430C7356C1C7C8102e2': '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
  '0xA83c336B20401Af773B6219BA5027174338D1836': '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
  '0xf220D3b4DFb23C4ade8C88E526C1353AbAcbC38F': '0x064ddbf252714bcd4cb79f679e8c12df96d998ce07bbb13b3118c1dbf4a31942',
  '0x0408EF011960d02349d50286D20531229BCef773': '0x44c70b30fed5c3a07358a52c2fb028f651031010ef99e4d8c3b45c208e88a264',
}
const MULTISEND_CALL_ONLY = Object.keys(CALL_ONLY_CODE) as Address[]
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
const byId = new Map(CHAINS.map(c => [c.id, c]))
export function chainOf(key: string | number): Chain | undefined {
  const k = String(key).toLowerCase()
  const c = typeof key === 'number' ? byId.get(key)
    : CHAINS.find(c => String(c.id) === k || c.short.toLowerCase() === k || slug(c.name) === slug(k) || slug(c.name.split(' ')[0]) === slug(k))
  const id = c?.id ?? (/^\d+$/.test(k) ? Number(k) : undefined)
  if (id === undefined) return undefined
  const rpcs = config.rpc[id] ? [config.rpc[id]] : c?.rpcs
  if (!rpcs?.length) return undefined
  return { ...(c ?? { id, name: `Chain ${id}`, short: String(id), symbol: 'ETH', explorer: '' }), rpcs }
}
export const chainName = (id: number) => chainOf(id)?.name ?? `Chain ${id}`

// Include only the actions Safe Sync uses in the single-file browser build.
type Reads = Pick<PublicActions, 'call' | 'estimateGas' | 'getBalance' | 'getBlock' | 'getBlockNumber' | 'getCode' |
  'getEnsAddress' | 'getGasPrice' | 'getTransaction' | 'getTransactionReceipt' | 'getChainId' | 'readContract' | 'waitForTransactionReceipt'>
function rpcClient(chainId: number, transport: Transport) {
  // Reading a linked Safe or simulating its calldata must not dispatch requests to off-chain gateways.
  return createClient({ chain: chainId === 1 ? mainnet : undefined, transport, ccipRead: false }).extend((c): Reads => ({
    call: args => call(c, args),
    estimateGas: args => estimateGas(c, args),
    getBalance: args => getBalance(c, args),
    getBlock: args => getBlock(c, args),
    getBlockNumber: args => getBlockNumber(c, args),
    getCode: args => getCode(c, args),
    // Explicitly entered ENS names can use their resolver when composing. Signing links contain only addresses.
    getEnsAddress: args => getEnsAddress({ ...c, ccipRead: undefined }, args),
    getGasPrice: () => getGasPrice(c),
    getTransaction: args => getTransaction(c, args),
    getTransactionReceipt: args => getTransactionReceipt(c, args),
    getChainId: () => getChainId(c),
    readContract: args => readContract(c, args),
    waitForTransactionReceipt: args => waitForTransactionReceipt(c, args),
  }))
}
export type RpcClient = ReturnType<typeof rpcClient>
const rpcFetch = { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' } as const
const transportFor = (url: string) => http(url, { retryCount: 0, timeout: 15_000, fetchOptions: rpcFetch })

/** Only this endpoint may receive transaction bytes. Never fail over to a different provider. */
export function transactionClient(chainId: number, url = chainOf(chainId)?.rpcs[0]): RpcClient {
  if (!url) throw new Error(`No RPC for chain ${chainId}; add one in Settings`)
  return rpcClient(chainId, transportFor(url))
}

const clients = new Map<number, { urls: string; client: RpcClient }>()
export function client(chainId: number): RpcClient {
  const c = chainOf(chainId)
  if (!c) throw new Error(`No RPC for chain ${chainId}; add one in Settings`)
  const urls = c.rpcs.join('\n'), cached = clients.get(chainId)
  if (cached?.urls === urls) return cached.client
  // No JSON-RPC batching: free RPCs cap or mangle batches, and HTTP/2 makes single calls cheap.
  // Retry the set once. Retrying each transport as well multiplies waits before the fallback can help.
  const transports = c.rpcs.map(transportFor)
  const rpc = rpcClient(chainId, fallback(transports, { retryCount: 1 }))
  clients.set(chainId, { urls, client: rpc })
  return rpc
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
export const validProposerLabel = (s: string) => s.length <= 50 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)

/** Read the whole target. A loose search for chain:address loses all but the last chain in a list. */
function addTargetLine(line: string, targets: Target[], errors: string[], draft: boolean) {
  const m = line.match(/^([a-z0-9,-]+):(0x[0-9a-fA-F]{40})$/i)
  if (!m) { errors.push(`Expected "chain,chain:0xSafe", not "${line}"`); return }
  const safe = getAddress(m[2].toLowerCase())
  if (draft && (!isAddress(m[2]) || safe === ZERO)) { errors.push(`Invalid Safe address in "${line}"`); return }
  for (const name of m[1].split(',')) {
    const c = chainOf(name)
    if (!c) errors.push(`Unknown chain "${name}"`)
    else if (targets.some(t => t.chainId === c.id && t.safe === safe)) {
      if (draft) errors.push(`Duplicate target "${c.id}:${safe}"`)
    } else targets.push({ chainId: c.id, safe })
    if (targets.length > MAX_TXS) return
  }
}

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
  if (!path.startsWith('proposers/') || path.length > 65_536) return { targets, changes, errors: ['Invalid proposer link'] }
  const delegates = new Set<string>()
  for (const part of path.slice('proposers/'.length).split('/').filter(Boolean)) {
    const c = part.match(/^([+-])(0x[0-9a-fA-F]{40})(?::(.*))?$/)
    if (c) {
      const delegate = getAddress(c[2].toLowerCase())
      if (delegates.has(delegate)) { errors.push(`More than one change for ${delegate}`); continue }
      delegates.add(delegate)
      if (delegates.size > MAX_TXS) { errors.push('Too many proposer changes'); break }
      let label
      try { label = decodeURIComponent(c[3] ?? '') } catch { errors.push('Invalid proposer label'); continue }
      if (!validProposerLabel(label) || (c[1] === '-' && c[3] !== undefined)) { errors.push('Invalid proposer label'); continue }
      if (c[1] === '+') changes.add.push({ delegate, label: label.trim() })
      else changes.remove.push(delegate)
      continue
    }
    addTargetLine(part, targets, errors, false)
    if (targets.length > MAX_TXS) return { targets: [], changes, errors: ['Too many Safes in this link'] }
  }
  if (!targets.length && !errors.length) errors.push('No Safes in this link')
  return { targets, changes, errors }
}

/** A draft names its destinations and leaves the original action lines editable in Payload. */
export function parseDraft(text: string) {
  const targets: Target[] = [], payload: string[] = [], errors: string[] = []
  let signing: Signing | undefined
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^[a-z0-9,-]+:/i.test(line)) {
      addTargetLine(line, targets, errors, true)
      if (targets.length > MAX_TXS) { errors.push('Too many Safes in this draft'); break }
    } else if (/^signing(?:\s|$)/i.test(line)) {
      const mode = line.split(/\s+/).slice(1).join(' ') as Signing
      if (signing) errors.push(`Duplicate signing method in "${line}"`)
      else if (!SIGNINGS.includes(mode)) errors.push(`Expected signing service, link or onchain in "${line}"`)
      else signing = mode
    } else payload.push(line)
  }
  const lines = payload.join('\n')
  const parsed = parseActions(lines)
  for (const error of parsed.errors) errors.push(error)
  if (!errors.length && !targets.length) errors.push('Include a target such as chain:0xSafe.')
  if (!errors.length && !parsed.actions.length) errors.push('Include at least one action.')
  if (parsed.actions.length > MAX_CALLS) errors.push('Too many actions in this draft')
  return { targets, lines, signing: signing ?? DEFAULT_DRAFT_SIGNING, errors }
}

/** Split before decoding so a slash inside an argument stays in that argument. */
export function parseDraftPath(path: string): ReturnType<typeof parseDraft> {
  if (path.startsWith('draft/') && path.length <= 65_536) {
    try {
      const lines = path.slice('draft/'.length).split('/').map(decodeURIComponent)
      if (!lines.some(l => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(l))) return parseDraft(lines.join('\n'))
    } catch { /* malformed percent encoding */ }
  }
  return { targets: [], lines: '', signing: DEFAULT_DRAFT_SIGNING, errors: ['Invalid draft link. Check the URL encoding or paste the draft as text.'] }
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
    if (!quote && ch === '#' && !cur) break // a comment, never a # inside an argument
    if (ch === '"') quote = !quote
    if (!quote && (ch === '[' || ch === '(')) depth++
    if (!quote && (ch === ']' || ch === ')')) depth--
    if (/\s/.test(ch) && !depth && !quote) { if (cur) out.push(cur); cur = '' } else cur += ch
  }
  if (quote || depth) throw new Error('Unclosed or mismatched quote, bracket or parenthesis')
  if (cur) out.push(cur)
  return out
}

function actionAddress(s: string) {
  if (s === 'self' || isAddress(s) || isName(s)) return s
  throw new Error(`"${s}" is not an address, name.eth or self`)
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
    const line = raw.trim()
    if (!line) continue
    try {
      const t = tokenize(line)
      if (!t.length) continue
      const arrow = t.join(' ').match(/^(\S+)\s*->\s*(\S+)$/), kw = t[0].toLowerCase()
      if (arrow) actions.push({ kind: 'swap', old: actionAddress(arrow[1]), new: actionAddress(arrow[2]) })
      else if (kw === 'swap' && t.length === 3) actions.push({ kind: 'swap', old: actionAddress(t[1]), new: actionAddress(t[2]) })
      else if ((kw === 'add' || kw === 'remove') && t.length === 2) actions.push({ kind: kw, owner: actionAddress(t[1]) })
      else if (kw === 'threshold' && t.length === 2 && /^\d+$/.test(t[1])) {
        const n = Number(t[1])
        if (!Number.isSafeInteger(n) || n < 1) throw new Error('Use a positive integer threshold')
        actions.push({ kind: 'threshold', n })
      } else {
        let [to, ...rest] = t, value = 0n
        actionAddress(to)
        if (rest[0]?.startsWith('value=')) {
          const v = rest.shift()!.slice(6)
          if (/^(?:\d+|\d*\.\d{1,18})eth(?:er)?$/i.test(v)) value = parseEther(v.replace(/eth(?:er)?$/i, ''))
          else if (validValue(v)) value = BigInt(v)
          else throw new Error('Use a non-negative integer value in wei')
          if (value >= 1n << 256n) throw new Error('Value exceeds uint256')
        }
        if (!rest.length) actions.push({ kind: 'call', to, value, data: '0x' })
        else if (rest[0].startsWith('0x') && rest.length === 1) {
          if (!/^0x([0-9a-fA-F]{2}|\{self\})*$/.test(rest[0])) throw new Error('calldata must be hex bytes (may contain {self})')
          actions.push({ kind: 'call', to, value, data: rest[0] })
        } else {
          const fn = parseAbiItem(`function ${rest[0]}`) as AbiFunction
          if (fn.inputs.length !== rest.length - 1) throw new Error(`${fn.name} takes ${fn.inputs.length} arguments, got ${rest.length - 1}`)
          actions.push({ kind: 'call', to, value, fn, args: rest.slice(1) })
        }
      }
    } catch (e) { errors.push(`${msg(e)} — in "${line}"`) }
  }
  return { actions, errors }
}

/** Transaction Builder JSON → action lines, through the same conversion as a queued Safe transaction. */
export function linesFromTxBuilder(j: any): string {
  if (!Array.isArray(j.transactions) || !j.transactions.length) throw new Error('missing transactions[]')
  const src: string | undefined = j.meta?.createdFromSafeAddress
  if (src != null && (typeof src !== 'string' || !isAddress(src, { strict: false }))) throw new Error('Bad source Safe address')
  return j.transactions.map((t: any, n: number) => {
    if (t.operation != null && t.operation !== 0 && t.operation !== '0') throw new Error(`Call ${n + 1} must be a CALL`)
    if (typeof t.to !== 'string' || !isAddress(t.to, { strict: false })) throw new Error(`Bad target in call ${n + 1}`)
    const value = t.value ?? '0'
    if (!validValue(value) && !(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) throw new Error(`Bad value in call ${n + 1}`)
    if (t.data != null && (typeof t.data !== 'string' || !validData(t.data))) throw new Error(`Bad calldata in call ${n + 1}`)
    let data: string = t.data && t.data !== '0x' ? t.data : '0x'
    if (t.contractMethod) {
      const fn = { type: 'function', name: t.contractMethod.name, inputs: t.contractMethod.inputs, outputs: [], stateMutability: 'nonpayable' } as AbiFunction
      const encode = () => encodeFunctionData({ abi: [fn], args: fn.inputs.map(i => coerce(i.type, t.contractInputsValues?.[i.name!] ?? '', getAddress)) })
      if (data === '0x') data = encode()
      // When the file supplies two descriptions, we must be able to check that they agree.
      else if (t.contractInputsValues || !fn.inputs?.length) {
        const named = encode()
        if (named.toLowerCase() !== data.toLowerCase())
          throw new Error(`Call ${n + 1}'s data isn't ${fn.name} with its contractInputsValues: the file doesn't say what it does`)
      }
    }
    return replicateLine({ to: t.to, value: String(value), data, operation: 0 }, src)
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
      const { functionName, args } = decodeExact(SAFE_ABI, c.data as Hex) as { functionName: string; args: readonly any[] }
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
 * One Safe transaction as Transaction Builder JSON, its calls exactly as they are. Importing a link uses only the
 * transaction itself, regardless of any draft supplied alongside it. `self` says the Safe's own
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

async function checkCode(c: RpcClient, safe: Address) {
  const code = await c.getCode({ address: safe })
  if (!code || code === '0x') throw new Error('No contract at this address')
}

async function readState(c: RpcClient, safe: Address): Promise<SafeState> {
  const read = (functionName: any) => c.readContract({ address: safe, abi: SAFE_ABI, functionName }) as Promise<any>
  const [version, owners, threshold, nonce, head] = await Promise.all([read('VERSION'), read('getOwners'), read('getThreshold'), read('nonce'), c.getBlock()])
  const stale = staleness(Number(head.timestamp) * 1000)
  if (stale) throw new Error(stale)
  return { version, owners, threshold: Number(threshold), nonce: Number(nonce) }
}

// Empty calldata results often arrive before eth_getCode. Wait for the more useful
// "No contract" diagnosis on failure without serializing a successful read.
async function withSafeCode<T>(c: RpcClient, safe: Address, read: () => Promise<T>): Promise<T> {
  const code = checkCode(c, safe)
  try {
    const [, result] = await Promise.all([code, read()])
    return result
  } catch (error) {
    await code
    throw error
  }
}

/** For a known target, do all the checks together. No state is reused between reads. */
export async function readSafe(chainId: number, safe: Address): Promise<SafeState> {
  const c = client(chainId)
  return withSafeCode(c, safe, () => readState(c, safe))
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
 * Undefined when the chain can't tell. A nested call can emit such an event too, so an event that shares its
 * transaction with another of this Safe's counts only when that transaction executed them together (`together`).
 */
export async function executedAt(chainId: number, safe: Address, nonce: number, since: number): Promise<Executed | undefined> {
  const c = client(chainId), head = await c.getBlockNumber({ cacheTime: 0 }) // not the few-seconds-old cached one
  const now = Number(await c.readContract({ address: safe, abi: SAFE_ABI, functionName: 'nonce', blockNumber: head }))
  type Log = { address: string; topics: Hex[]; data: Hex; transactionHash: Hex; removed?: boolean }
  /**
   * Safe{Wallet} executes several queued transactions in one, through MultiSendCallOnly. `logs` are that transaction's
   * execution events in order. True when each is one execTransaction that the transaction sent to the Safe itself, and
   * the `at`th call hashes to its event at `nonce`. A nested call's event has no call of its own there.
   */
  const together = async (logs: Log[], at: number) => {
    try {
      const t = await c.getTransaction({ hash: logs[0].transactionHash }), code = t.to && CALL_ONLY_CODE[getAddress(t.to)]
      if (!t.to || !code || keccak256(await c.getCode({ address: t.to }) ?? '0x') !== code) return false
      const sent = unpackMultiSend(t.input).filter(x => same(x.to, safe)).flatMap(x => {
        try { const d = decodeExact(SAFE_ABI, x.data); return d.functionName === 'execTransaction' ? [d.args.slice(0, 9)] : [] } catch { return [] }
      })
      if (sent.length !== logs.length) return false
      const hash = await c.readContract({ address: safe, abi: SAFE_ABI, functionName: 'getTransactionHash', args: [...sent[at], BigInt(nonce)] as any })
      return same(hash as string, loggedHash(logs[at]))
    } catch { return false }
  }
  const found: Log[] = [] // newest first: the one that used `nonce` is the (now - nonce)th
  let to = head, span = 50_000n
  for (let reads = 0; nonce < now && reads < 40; reads++) {
    const from = to >= span ? to - span + 1n : 0n
    let logs: Log[]
    try { logs = await c.request({ method: 'eth_getLogs', params: [{ address: safe, topics: [EXECUTION_TOPICS], fromBlock: toHex(from), toBlock: toHex(to) }] }) as any }
    catch { if (span <= 1_000n) return undefined; span /= 5n; continue } // RPCs cap the range differently
    found.push(...logs.filter(l => isExecutionLog(l, safe)).reverse())
    if (found.length >= now - nonce) {
      const l = found[now - nonce - 1], shared = found.filter(x => x.transactionHash === l.transactionHash).reverse()
      if (shared.length > 1 && !await together(shared, shared.indexOf(l))) return undefined
      return { hash: loggedHash(l), ok: l.topics[0] === EXECUTION_TOPICS[0], tx: l.transactionHash }
    }
    if (from === 0n || Number((await c.getBlock({ blockNumber: from })).timestamp) * 1000 < since) return undefined
    to = from - 1n
  }
  return undefined
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// Stagger the probes, keeping a slow primary alive until a fallback answers or the
// entire chain's budget expires. Never combine a code probe and state from different RPCs.
async function discover(chainId: number, safe: Address, timeoutMs: number, signal?: AbortSignal): Promise<SafeState> {
  const chain = chainOf(chainId)
  if (!chain) throw new Error(`No RPC for chain ${chainId}; add one in Settings`)
  if (signal?.aborted) throw new Error('Cancelled')
  const { rpcs } = chain
  const stop = new AbortController(), cancel = () => stop.abort(new Error('Cancelled'))
  signal?.addEventListener('abort', cancel)
  const deadline = setTimeout(() => stop.abort(new Error('timed out')), timeoutMs)
  let next: ReturnType<typeof setTimeout> | undefined
  const probe = async (url: string) => {
    const c = rpcClient(chainId, http(url, {
      retryCount: rpcs.length === 1 ? 1 : 0, timeout: 0,
      fetchOptions: { ...rpcFetch, signal: stop.signal },
      // A Retry-After delay can outlast the scan.
      onFetchRequest: () => stop.signal.throwIfAborted(),
    }))
    await checkCode(c, safe)
    return readState(c, safe)
  }
  try {
    return await new Promise<SafeState>((resolve, reject) => {
      let i = 0, pending = 0
      stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true })
      function start() {
        clearTimeout(next)
        if (stop.signal.aborted) return
        pending++
        probe(rpcs[i++]).then(resolve, e => {
          if (stop.signal.aborted) return
          pending--
          if (notHere(e) || isStale(msg(e))) reject(e)
          else if (i < rpcs.length) start()
          else if (!pending) reject(e)
        })
        if (i < rpcs.length) next = setTimeout(start, timeoutMs / rpcs.length)
      }
      start()
    })
  } finally {
    clearTimeout(next)
    clearTimeout(deadline)
    signal?.removeEventListener('abort', cancel)
    stop.abort()
  }
}

export type Found = { chainId: number; safe: Address; state?: SafeState; error?: string }

/** Looks for a Safe at `safe` on every chain with an RPC. Chains without it are left out; unreachable ones come back with an error. */
export async function findSafe(safe: Address, timeoutMs = 8000, chainIds?: number[], onChecked?: () => void, signal?: AbortSignal): Promise<Found[]> {
  const ids = chainIds ?? [...new Set([...CHAINS.map(c => c.id), ...Object.keys(config.rpc).map(Number)])]
  const found = await Promise.all(ids.map(async (chainId): Promise<Found | null> => {
    try { return { chainId, safe, state: await discover(chainId, safe, timeoutMs, signal) } }
    catch (e) { return signal?.aborted || notHere(e) ? null : { chainId, safe, error: msg(e) } }
    finally { onChecked?.() }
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
  if (/^u?int/.test(type)) {
    if (!s || (typeof v === 'number' && !Number.isSafeInteger(v))) throw new Error('Use an exact integer string')
    return BigInt(s)
  }
  if (type === 'bool') {
    if (s !== 'true' && s !== 'false') throw new Error('Expected true or false')
    return s === 'true'
  }
  return s
}

export function packMultiSend(calls: Call[]): Hex {
  const packed = concat(calls.map(c => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, c.to, c.value, BigInt(size(c.data)), c.data])))
  return encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend', args: [packed] })
}

/** The calls in a multiSend, only if every byte is accounted for exactly as MultiSend reads it: anything else throws. */
export function unpackMultiSend(data: Hex): (Call & { operation: number })[] {
  // Use the link codec's strict reader. It checks the selector, offset, length and zero padding
  // as well as every inner operation and boundary, without re-encoding the whole outer call.
  const calls = validData(data) && splitMultiSend(hexToBytes(data))
  if (!calls) throw new Error('Malformed multiSend')
  if (!calls.length) throw new Error('Empty multiSend')
  return calls.map(c => ({ operation: c.op, to: getAddress(hex(c.to)), value: c.value, data: hex(c.data) }))
}

/** Decodes calldata only if it is exactly what the ABI encodes for those arguments: no extra, short or odd bytes. */
function decodeExact<const A extends readonly AbiFunction[]>(abi: A, data: Hex) {
  const d = decodeFunctionData({ abi: abi as readonly AbiFunction[], data })
  if (encodeFunctionData({ abi: abi as readonly AbiFunction[], functionName: d.functionName, args: d.args } as any).toLowerCase() !== data.toLowerCase()) throw new Error('Not canonical calldata')
  return d
}

const deployed = new WeakMap<RpcClient, Map<Address, Promise<Address>>>()
/** First candidate with code. A change of RPC starts with fresh library probes. */
function firstDeployed(c: RpcClient, candidates: Address[]): Promise<Address> {
  let libraries = deployed.get(c)
  if (!libraries) deployed.set(c, libraries = new Map())
  const key = candidates[0]
  if (!libraries.has(key)) libraries.set(key, (async () => {
    for (const a of candidates) {
      const code = await c.getCode({ address: a })
      if (code && code !== '0x' && (!CALL_ONLY_CODE[a] || keccak256(code) === CALL_ONLY_CODE[a])) return a
    }
    throw new Error('No canonical Safe library deployed on this chain')
  })().catch(e => { libraries.delete(key); throw e }))
  return libraries.get(key)!
}

/** Check each distinct external contract once per preparation, never once per transfer. Keep a
 * large import from issuing hundreds of simultaneous requests to the same RPC. */
async function checkTargets(c: RpcClient, safe: Address, calls: Call[]) {
  const targets = [...new Set(calls.filter(x => x.data !== '0x' && !same(x.to, safe)).map(x => x.to))]
  const missing = new Set<Address>()
  let next = 0
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
    while (next < targets.length) {
      const address = targets[next++]
      const code = await c.getCode({ address })
      if (!code || code === '0x') missing.add(address)
    }
  }))
  if (missing.size) throw new Error(`No contract at ${targets.filter(a => missing.has(a)).map(a => short(a)).join(', ')} on this chain`)
}

export type Prepared = Target & { state?: SafeState; tx?: Tx; hash?: Hex; owners?: Address[]; threshold?: number; notes: string[]; sim?: Sim; error?: string; skip?: string }
export type Sim = { ok: true; gas: bigint } | { ok: false; error: string; definite: boolean }

/**
 * Reads one Safe, builds its transaction, simulates it and cross-checks the hash on-chain. Never throws.
 * `nonceFor` gets the transaction at the Safe's on-chain nonce and returns the nonce to use (see pickNonce).
 */
export async function prepareTarget(t: Target, actions: Action[], names: Record<string, Address>, nonceFor?: (tx: Tx) => Promise<number>,
  rpc?: RpcClient, onPayload?: (data: Hex) => void): Promise<Prepared> {
  const p: Prepared = { ...t, notes: [] }
  try {
    const c = rpc ?? transactionClient(t.chainId)
    const state = p.state = await withSafeCode(c, t.safe, () => readState(c, t.safe))
    if (!VERSIONS.includes(state.version)) throw new Error(`Safe ${state.version} is not supported (1.3.0, 1.4.1, 1.5.0)`)
    const b = buildCalls(actions, t.safe, state, names)
    p.notes.push(...b.notes); p.owners = b.owners; p.threshold = b.threshold
    if (!b.calls.length) { p.skip = 'Already in sync'; return p }
    const [, multi, accessor] = await Promise.all([
      checkTargets(c, t.safe, b.calls),
      b.calls.length > 1 ? firstDeployed(c, MULTISEND_CALL_ONLY) : undefined,
      firstDeployed(c, SIMULATE_TX_ACCESSOR).catch(unavailable),
    ])
    const payload = multi ? { to: multi, value: 0n, data: packMultiSend(b.calls) } : b.calls[0]
    const tx: Tx = { chainId: t.chainId, safe: t.safe, nonce: state.nonce, to: payload.to, value: payload.value.toString(), data: payload.data, operation: multi ? 1 : 0 }
    checkOperation(tx)
    onPayload?.(tx.data)
    if (nonceFor) tx.nonce = await nonceFor(tx)
    const [onchain, sim] = await Promise.all([onchainHash(tx, c), typeof accessor === 'string' ? simulateWith(c, tx, accessor) : accessor])
    p.tx = tx; p.hash = safeTxHash(tx); p.sim = sim
    if (onchain !== p.hash) throw new Error(`Hash mismatch: local ${p.hash}, on-chain ${onchain}`)
    if (!sim.ok && sim.definite) throw new Error(`Simulation reverted: ${sim.error}`)
  } catch (e) { p.error = msg(e) }
  return p
}

export async function onchainHash(tx: Tx, c = transactionClient(tx.chainId)): Promise<Hex> {
  return c.readContract({ address: tx.safe, abi: SAFE_ABI, functionName: 'getTransactionHash', args: [tx.to, BigInt(tx.value), tx.data, tx.operation, 0n, 0n, 0n, ZERO, ZERO, BigInt(tx.nonce)] })
}

/** A failed integrity check is distinct from a temporarily unavailable RPC or service. */
export class UnsafeTransaction extends Error {}

// Full runtime hashes of the proxies deployed by the canonical 1.3.0 and 1.4.1 factories
// in test/fixtures/safe-contracts.json. Both delegate through the low 20 bytes of slot zero.
const SAFE_PROXY_CODE = new Set<Hex>([
  '0xb89c1b3bdf2cf8827818646bce9a8f6e372885f8c55e5c07acbd307cb133b000',
  '0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c',
])
export type SafeProxy = { implementation: Address; runtimeHash: Hex; blockNumber: bigint }

/** Resolve only a recognized Safe proxy, on one endpoint at one block. No transaction data goes to the RPC.
 * Recheck the review between reads so leaving the page or withdrawing consent stops the lookup. */
export async function readSafeProxy(chainId: number, safe: Address, check: () => void): Promise<SafeProxy> {
  const c = transactionClient(chainId)
  check()
  if (await c.getChainId() !== chainId) throw new UnsafeTransaction('The RPC is on a different chain')
  check()
  const { number: blockNumber, timestamp } = await c.getBlock()
  if (typeof blockNumber !== 'bigint' || blockNumber < 0n || typeof timestamp !== 'bigint' || staleness(Number(timestamp) * 1000))
    throw new UnsafeTransaction('No recent block for the Safe proxy lookup')
  check()
  const code = await c.getCode({ address: safe, blockNumber })
  const runtimeHash = code && /^0x[0-9a-fA-F]{342}$/.test(code) && keccak256(code)
  if (!runtimeHash || !SAFE_PROXY_CODE.has(runtimeHash)) throw new UnsafeTransaction('Unrecognized Safe proxy code')
  check()
  const slot = await c.request({ method: 'eth_getStorageAt', params: [safe, '0x0', toHex(blockNumber)] })
  if (typeof slot !== 'string' || !/^0x0{24}[0-9a-fA-F]{40}$/.test(slot)) throw new UnsafeTransaction('Invalid Safe proxy storage')
  const implementation = getAddress(`0x${slot.slice(-40)}`)
  if (same(implementation, safe) || same(implementation, ZERO) || same(implementation, SENTINEL))
    throw new UnsafeTransaction('Invalid Safe implementation')
  check()
  const deployed = await c.getCode({ address: implementation, blockNumber })
  if (!deployed || !/^0x(?:[0-9a-fA-F]{2})+$/.test(deployed)) throw new UnsafeTransaction('No code at the Safe implementation')
  return { implementation, runtimeHash, blockNumber }
}

/** Safe Sync authors only ordinary CALLs and exact MultiSendCallOnly envelopes. Other delegation is out of scope. */
export function checkOperation(tx: Tx) {
  if (tx.operation === 0) return
  if (tx.operation !== 1 || !CALL_ONLY_CODE[getAddress(tx.to)] || tx.value !== '0')
    throw new UnsafeTransaction('Only a zero-value MultiSendCallOnly DELEGATECALL is supported')
  let calls
  try { calls = unpackMultiSend(tx.data) } catch { throw new UnsafeTransaction('Invalid MultiSendCallOnly calldata') }
  if (calls.some(c => c.operation !== 0)) throw new UnsafeTransaction('MultiSendCallOnly must contain only CALLs')
  // v1.5.0 substitutes the Safe itself for a zero recipient. Earlier releases use the supplied address.
  if (calls.some(c => same(c.to, ZERO))) throw new UnsafeTransaction('Specify the exact recipient instead of zero in a MultiSend')
}

/** Safe to run on open and refresh. Inspect the chain and code without sending the proposed calls. */
export async function reviewSafe(tx: Tx, expected: Hex, c = client(tx.chainId)): Promise<SafeState> {
  checkOperation(tx)
  if (safeTxHash(tx) !== expected) throw new UnsafeTransaction('The transaction changed after review')
  const [st, id, code] = await withSafeCode(c, tx.safe, () => Promise.all([
    readState(c, tx.safe), c.getChainId(),
    tx.operation === 1 ? c.getCode({ address: tx.to }) : undefined,
  ]))
  if (id !== tx.chainId) throw new UnsafeTransaction('The RPC is on a different chain')
  if (!VERSIONS.includes(st.version)) throw new UnsafeTransaction('Unsupported Safe version')
  if (tx.operation === 1 && (!code || keccak256(code) !== CALL_ONLY_CODE[getAddress(tx.to)]))
    throw new UnsafeTransaction('The MultiSendCallOnly runtime code does not match the Safe deployment')
  if (!Number.isSafeInteger(st.nonce) || st.nonce < 0 || !(st.threshold >= 1 && st.threshold <= st.owners.length)
    || new Set(st.owners.map(a => a.toLowerCase())).size !== st.owners.length || st.owners.some(a => same(a, ZERO) || same(a, SENTINEL)))
    throw new UnsafeTransaction('Invalid Safe owners, threshold or nonce')
  return st
}

/** Always repeat the checks and ask the Safe to hash the full transaction before involving the wallet. */
export async function checkedSafe(tx: Tx, expected: Hex, c = transactionClient(tx.chainId)): Promise<SafeState> {
  const st = await reviewSafe(tx, expected, c)
  const hash = await onchainHash(tx, c)
  if (hash !== expected) throw new UnsafeTransaction(`Hash mismatch: the Safe computes ${hash}`)
  return st
}

const unavailable = (e: unknown): Sim => ({ ok: false, error: `Could not simulate (${short(msg(e), 80)})`, definite: false })
export async function simulate(tx: Tx, c = transactionClient(tx.chainId)): Promise<Sim> {
  const accessor = await firstDeployed(c, SIMULATE_TX_ACCESSOR).catch(unavailable)
  return typeof accessor === 'string' ? simulateWith(c, tx, accessor) : accessor
}

/** Runs the payload from the Safe's own context via simulateAndRevert (no signatures, no state overrides). */
async function simulateWith(c: RpcClient, tx: Tx, accessor: Address): Promise<Sim> {
  try {
    const inner = encodeFunctionData({ abi: ACCESSOR_ABI, functionName: 'simulate', args: [tx.to, BigInt(tx.value), tx.data, tx.operation] })
    await c.call({ to: tx.safe, data: encodeFunctionData({ abi: SAFE_ABI, functionName: 'simulateAndRevert', args: [accessor, inner] }) })
    return { ok: false, error: 'simulateAndRevert did not revert', definite: false }
  } catch (e) {
    const d = revertData(e)
    if (!d || size(d) < 64 + 96) return unavailable(e)
    // The outer revert is expected. Only a successful accessor call carries a simulation verdict.
    try {
      if (hexToBigInt(slice(d, 0, 32)) !== 1n || hexToBigInt(slice(d, 32, 64)) !== BigInt(size(d) - 64)) return unavailable(e)
      const [estimate, success, ret] = decodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'bytes' }], slice(d, 64))
      return success ? { ok: true, gas: estimate } : { ok: false, error: revertReason(ret), definite: true }
    } catch { return unavailable(e) }
  }
}

export function revertData(e: any): Hex | undefined {
  for (let x = e; x; x = x.cause) {
    for (const d of [x.data, x.data?.data, x.error?.data]) if (typeof d === 'string' && /^0x[0-9a-f]*$/i.test(d) && d.length > 2) return d as Hex
  }
  return msg(e).match(/0x[0-9a-f]{8,}/i)?.[0] as Hex | undefined
}

export function revertReason(ret: Hex): string {
  if (ret.startsWith('0x08c379a0')) {
    try { return decodeAbiParameters([{ type: 'string' }], slice(ret, 4))[0] as string } catch { /* show the raw revert */ }
  }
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

// Opened transactions have only primitive fields and are frozen. Reuse their exact hashes for the
// fingerprint, row and signature bundles. Drafts can still change nonce, so always recompute those.
const hashes = new WeakMap<Tx, Hex>()
export function safeTxHash(tx: Tx): Hex {
  const previous = hashes.get(tx)
  if (previous) return previous
  const hash = hashTypedData({ domain: domain(tx), types: SAFE_TX_TYPES, primaryType: 'SafeTx', message: message(tx) })
  if (Object.isFrozen(tx)) hashes.set(tx, hash)
  return hash
}

/** Check a source transaction against the requested Safe hash before interpreting or copying it. Transactions
 * authored elsewhere can specify gas and refunds. Include them in this check, never in the new transaction. */
export function checkServiceTx(chainId: number, expected: Hex, t: {
  safeTxHash: Hex; safe: Address; nonce: string | number; to: Address; value: string; data: Hex | null; operation: number
  gasToken?: Address | null; refundReceiver?: Address | null
  safeTxGas?: string | number; baseGas?: string | number; gasPrice?: string | number
}) {
  const integer = (v: number | string) => {
    if (typeof v === 'number' ? !index(v) : !validValue(v)) throw new Error('Invalid transaction number from Safe API')
    return BigInt(v)
  }
  if (t.operation !== 0 && t.operation !== 1) throw new Error('Invalid operation from Safe API')
  const tx: Tx = { chainId, safe: t.safe, nonce: Number(integer(t.nonce)), to: t.to, data: t.data ?? '0x', value: t.value, operation: t.operation }
  validateBatch({ txs: [tx], created: 0, labels: {}, title: '', src: null })
  const computed = hashTypedData({ domain: domain(tx), types: SAFE_TX_TYPES, primaryType: 'SafeTx',
    message: { ...message(tx), safeTxGas: integer(t.safeTxGas ?? 0), baseGas: integer(t.baseGas ?? 0), gasPrice: integer(t.gasPrice ?? 0),
      gasToken: t.gasToken ?? ZERO, refundReceiver: t.refundReceiver ?? ZERO } })
  if (computed !== expected.toLowerCase() || computed !== t.safeTxHash?.toLowerCase())
    throw new UnsafeTransaction('Safe API transaction does not match the requested hash')
  return tx
}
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
  if (!isSignature(sig)) throw new Error('Expected a 65-byte signature from the wallet')
  const v = parseInt(sig.slice(-2), 16)
  if (v === 0 || v === 1) return (sig.slice(0, -2) + (v + 27).toString(16)) as Hex
  if (v !== 27 && v !== 28) throw new Error('Unexpected recovery id from the wallet')
  return sig
}

const isSignature = (sig: unknown) => typeof sig === 'string' && /^0x[0-9a-fA-F]{130}$/.test(sig)

/**
 * Recovers who produced a Safe signature: ECDSA (v 27/28) or eth_sign (v 31/32).
 * Pre-approved hashes (v 1) and contract signatures (v 0) prove nothing by themselves, so they don't count.
 */
export async function sigOwner(hash: Hex, sig: Hex): Promise<Address | undefined> {
  if (!isSignature(sig)) return undefined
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

// A link is its batch, deflated, as base64url. Version 3 stores each distinct payload once and a MultiSend as
// its calls. It can omit the Safe's own address (so many Safes can share one payload) and the zero padding in
// ABI words. Version 4 carries one transaction, with options for bytecode and repeated calls (compact.ts).
// Sometimes DEFLATE does better with padding left in place. Versions 1 and 2 were JSON and
// still open: 1 an ordinary link, 2 a link or on-chain batch with its mode in `m`. A link whose version or mode isn't
// known is refused, never read as something else.
type Packed = { v: 1 | 2; m?: Batch['signing']; title: string; created: number; labels: Record<string, string>; src: unknown; p: [string, string, string, number][]; t: [number, string, number, number][] }

/** Anything in a link bigger than this, as text or inflated, isn't something Safe Sync made. */
export const MAX_LINK = 1 << 20
/** The most calldata a link's payloads, and then its transactions, may come to once their padding is back. */
const MAX_DATA = 4 << 20
const index = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const validValue = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9]\d{0,77})$/.test(v) && BigInt(v) < 1n << 256n
const validData = (d: unknown): d is Hex => typeof d === 'string' && d.length % 2 === 0 && /^0x[0-9a-fA-F]*$/.test(d)

/** Apply the same bounds to old links, new links and batches being shared. */
function validateBatch(b: Batch): Batch {
  checkCount(b.txs.length)
  if (!SIGNINGS.includes(signingOf(b))) throw new Error('Unsupported signing mode')
  if (!index(b.created)) throw new Error('Bad creation time')
  let bytes = 0
  for (const t of b.txs) {
    if (!index(t.chainId) || !t.chainId || !index(t.nonce) || !validValue(t.value)) throw new Error('Bad transaction number')
    if (!isAddress(t.safe, { strict: false }) || same(t.safe, ZERO) || !isAddress(t.to, { strict: false })) throw new Error('Bad transaction address')
    if (t.operation !== 0 && t.operation !== 1) throw new Error('Bad operation')
    if (!validData(t.data)) throw new Error('Bad calldata')
    if ((bytes += (t.data.length - 2) / 2) > MAX_DATA) throw new Error('Too long')
  }
  return b
}

/** Check a signing page as a whole before rendering, doing network reads or considering any of its signatures. */
export function reviewBatch(b: Batch): Batch {
  validateBatch(b)
  const slots = new Set<string>()
  let calls = 0
  for (const tx of b.txs) {
    const slot = `${tx.chainId}:${tx.safe.toLowerCase()}:${tx.nonce}`
    if (slots.has(slot)) throw new Error('Two transactions use the same Safe and nonce on one chain')
    slots.add(slot)
    calls += tx.operation === 1 && MULTISEND_SET.has(tx.to.toLowerCase()) ? unpackMultiSend(tx.data).length : 1
    if (calls > MAX_CALLS) throw new Error('Too many calls in this batch')
    Object.freeze(tx)
  }
  Object.freeze(b.txs)
  // Review and import use the transaction fields alone. Discard all untrusted presentation and draft data.
  return Object.freeze({ ...b, title: '', labels: {}, src: null })
}

/** Bytes → deflate → base64url: what goes after a link's #. */
async function deflate(bytes: Uint8Array): Promise<string> {
  return base64url(new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()))
}
/** JSON → deflate → base64url: how versions 1 and 2 were written, and signatures once were. */
export const pack = (json: string): Promise<string> => deflate(new TextEncoder().encode(json))

export function base64url(bytes: Uint8Array & { toBase64?: (options: { alphabet: 'base64url'; omitPadding: boolean }) => string }): string {
  if (bytes.toBase64) return bytes.toBase64({ alphabet: 'base64url', omitPadding: true })
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
/** Accept just the canonical, unpadded spelling. Check lengths before decoding. */
export function unbase64url(s: string, max: number): Uint8Array<ArrayBuffer> {
  if (!s.length || s.length > max || s.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Not a Safe Sync link')
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/')), bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  if (base64url(bytes) !== s) throw new Error('Not a Safe Sync link')
  return bytes
}
/** The reverse of pack. */
export const unpack = async (s: string): Promise<string> => new TextDecoder().decode(await inflate(s))
/** The reverse of deflate, refusing to inflate past MAX_LINK. */
async function inflate(s: string): Promise<Uint8Array> {
  const bin = unbase64url(s, MAX_LINK)
  const reader = new Blob([bin]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if ((total += value.length) > MAX_LINK) { await reader.cancel(); throw new Error('Too long') }
    parts.push(value)
  }
  if (parts.length === 1) return parts[0]
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const p of parts) { bytes.set(p, offset); offset += p.length }
  return bytes
}

// Version 3, in order (whole numbers are varints, 7 bits a byte, low bits first; text carries its length in bytes):
//   3, the mode (0 Safe service, 1 link, 2 on-chain), the title, when it was made, the labels (address, name),
//   the draft as JSON (empty: none), the payloads, then each transaction: chain, Safe, nonce, which payload.
// A payload: flags (1 DELEGATECALL, 2 to the Safe itself, 4 a MultiSend as its calls), its target unless that's the
// Safe, its value, its calldata, and where in that calldata the Safe's own address goes back.
// Calldata: literal bytes (even header), or a selector and whole ABI words (odd header), each as how many zero
// bytes lead it (or, from 0x40, trail it) and then the rest. A MultiSend is each call's operation, target, value and calldata.
/** One distinct payload. `data` has zeros where the Safe's own address goes, at each offset in `at`. */
type Payload = { self: boolean; to: Uint8Array; value: bigint; op: 0 | 1; data: Uint8Array; at: number[] }
function putPayload(w: Writer, p: Payload, raw: boolean, calls?: Inner[]) {
  w.u8(p.op | (p.self ? 2 : 0) | (calls ? 4 : 0))
  if (!p.self) w.bytes(p.to)
  w.num(p.value)
  if (calls) { w.int(calls.length); for (const c of calls) { w.u8(c.op); w.bytes(c.to); w.num(c.value); putData(w, c.data, raw) } }
  else putData(w, p.data, raw)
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
      if (n > MAX_CALLS) throw new Error('Too many calls in this batch')
      const op = r.u8()
      if (op > 1) throw new Error('Bad operation')
      calls.push({ op, to: r.take(20), value: r.num(), data: getData(r, room) })
    }
    spend(room, 100 + 85 * calls.length)
    data = joinMultiSend(calls)
  } else data = getData(r, room)
  const at: number[] = []
  for (let n = r.int(), o = 0; n > 0; n--) {
    const delta = r.int()
    if ((at.length && delta < 20) || (o += delta) > data.length - 20 || data.subarray(o, o + 20).some(Boolean)) throw new Error('Bad payload')
    at.push(o)
  }
  return { self, to, value, op: (flags & 1) as 0 | 1, data, at }
}
/** Split a MultiSend only if reading the result gives back the exact calldata. */
function payloadBytes(p: Payload, raw: boolean): Uint8Array {
  const calls = splitMultiSend(p.data)
  for (const form of calls ? [calls, undefined] : [undefined]) {
    const w = writer()
    putPayload(w, p, raw, form)
    const bytes = w.done(), r = reader(bytes)
    try { if (sameBytes(getPayload(r, { left: MAX_DATA }).data, p.data) && r.end()) return bytes } catch { /* The plain form follows. */ }
  }
  throw new Error("This calldata is too long for a link")
}

function batchHeader(b: Batch) {
  const w = writer()
  w.u8(3); w.u8(SIGNINGS.indexOf(signingOf(b)))
  w.text(b.title); w.int(b.created)
  const labels = Object.entries(b.labels)
  w.int(labels.length)
  for (const [a, name] of labels) {
    if (!isAddress(a, { strict: false })) throw new Error('Bad label')
    w.bytes(hexToBytes(a)); w.text(name)
  }
  w.text(b.src == null ? '' : JSON.stringify(b.src))
  return w.done()
}

const samePayload = (a: Tx, b: Tx) =>
  a.data === b.data && a.to === b.to && a.value === b.value && a.operation === b.operation

// All three layouts use the same v3 fields. Only 'shared' replaces the Safe in calldata. Only 'raw'
// skips ABI word packing. In all three, a call to the Safe itself can omit its target.
function batchBytes(header: Uint8Array, txs: Tx[], layout: 'shared' | 'words' | 'raw') {
  const w = writer(), payloads: Uint8Array[] = [], keys = new Map<string, number>()
  w.bytes(header)
  let replaced = false
  // The same Safe often performs the same calls on many chains. Compare the exact fields first
  // so repeated rows need no hex conversion or scan for the Safe's address.
  const last = new Map<Address, { tx: Tx; safe: Uint8Array; i: number }>()
  const rows = txs.map(tx => {
    const prev = last.get(tx.safe)
    if (prev && samePayload(prev.tx, tx)) return { tx, safe: prev.safe, i: prev.i }
    const safe = hexToBytes(tx.safe), data = hexToBytes(tx.data), at: number[] = []
    if (layout === 'shared') {
      scan: for (let i = 0; i + 20 <= data.length; i++) {
        for (let k = 0; k < 20; k++) if (data[i + k] !== safe[k]) continue scan
        replaced = true
        at.push(i); data.fill(0, i, i + 20); i += 19
      }
    }
    const p: Payload = { self: same(tx.to, tx.safe), to: hexToBytes(tx.to), value: BigInt(tx.value), op: tx.operation, data, at }
    const key = [p.self ? 'self' : tx.to.toLowerCase(), p.value, p.op, hex(data), at].join(' ')
    let i = keys.get(key)
    if (i === undefined) { i = payloads.length; keys.set(key, i); payloads.push(payloadBytes(p, layout === 'raw')) }
    const row = { tx, safe, i }
    last.set(tx.safe, row)
    return row
  })
  w.int(payloads.length); payloads.forEach(w.bytes)
  w.int(rows.length)
  for (const { tx, safe, i } of rows) { w.int(tx.chainId); w.bytes(safe); w.int(tx.nonce); w.int(i) }
  return { bytes: w.done(), replaced }
}

// Limit the extra work, never the accepted batch size. Count repeated cross-chain payloads once,
// just as batchBytes does. Use a byte budget so the choice never depends on device speed.
const TRIAL_BYTES = 64 * 1024
function canOptimize(txs: Tx[]) {
  let left = TRIAL_BYTES
  const last = new Map<Address, Tx>()
  for (const tx of txs) {
    const prev = last.get(tx.safe)
    if (prev && samePayload(prev, tx)) continue
    if ((left -= (tx.data.length - 2) / 2) < 0) return false
    last.set(tx.safe, tx)
  }
  return true
}

const compress = (input: Uint8Array, level: 6 | 9, windowBits = 15) =>
  deflateRaw(input, { level, windowBits, memLevel: 8, strategy: 0 })

/** Compare raw DEFLATE streams, not uncompressed sizes. Unpadded base64url preserves that order.
 * Pin the encoders and break ties by trial order. Browser CompressionStream output varies by engine. */
export function compressV3(b: Batch) {
  validateBatch(b)
  const header = batchHeader(b), { bytes, replaced } = batchBytes(header, b.txs, 'shared')
  if (bytes.length > MAX_LINK) throw new Error('Too long')
  const baseline = compress(bytes, 6)
  let best: Uint8Array = baseline
  if (bytes.length <= TRIAL_BYTES && canOptimize(b.txs)) {
    const consider = (s: Uint8Array) => { if (s.length < best.length) best = s }
    consider(compress(bytes, 9))
    consider(compress(bytes, 9, 9))
    const inputs = [bytes]
    for (const layout of ['raw', 'words'] as const) {
      if (layout === 'words' && !replaced) continue
      const next = batchBytes(header, b.txs, layout).bytes
      if (next.length > TRIAL_BYTES || inputs.some(input => sameBytes(input, next))) continue
      inputs.push(next)
      consider(compress(next, 9))
    }
    for (const input of inputs) consider(deflateSync(input, { level: 9 }))
  }
  const packed = base64url(best)
  if (packed.length > MAX_LINK) throw new Error('Too long')
  return { packed, baseline }
}

/** Check the actual compressed output before replacing a reviewed batch. Compare every
 * transaction field as well as the identity used for signing and merging. */
async function checkedEncoding(batch: Batch, encoded: string) {
  const back = await decodeBatch(encoded)
  const matches = back.created === batch.created && signingOf(back) === signingOf(batch)
    && back.txs.length === batch.txs.length && back.txs.every((t, i) => {
      const tx = batch.txs[i]
      return t.chainId === tx.chainId && t.nonce === tx.nonce && same(t.safe, tx.safe) && same(t.to, tx.to)
        && t.operation === tx.operation && t.value === tx.value && (t.data === tx.data || same(t.data, tx.data))
    })
  if (!matches || batchKey(back) !== batchKey(batch)) throw new Error('The link does not match the reviewed transactions')
  return encoded
}

/** Keep the pre-array v4 winner too. It can still make a shorter complete URL
 * if restoring row indices would cost more than the new layout saves. */
export function compressV4(batch: Batch) {
  let compact: Uint8Array | undefined, array: Uint8Array | undefined
  try {
    for (const bytes of compactBatches(batch)) {
      const nested = isArrayFrame(bytes)
      for (const stream of [compress(bytes, 9), deflateSync(bytes, { level: 9 })]) {
        if (nested) {
          if (!array || stream.length < array.length) array = stream
        } else if (!compact || stream.length < compact.length) compact = stream
      }
    }
  } catch { /* Optional trials must never prevent sharing a valid v3 batch. */ }
  return { compact: compact && base64url(compact), array: array && base64url(array) }
}

// A new layout only enters the competition if it beats the previous writer.
// In particular, ties never require upgrading the recipient's app.
function candidates(packed: string, { compact, array }: ReturnType<typeof compressV4>) {
  const bodies = [packed]
  if (compact && compact.length < packed.length) bodies.unshift(compact)
  if (array && array.length < bodies[0].length) bodies.unshift(array)
  return bodies
}

export async function encodeBatch(b: Batch, maxVersion: 3 | 4 = 4): Promise<string> {
  const { packed } = compressV3(b)
  if (maxVersion === 3) return packed
  for (const body of candidates(packed, compressV4(b))) {
    if (body === packed || await checkedEncoding(b, body).catch(() => false)) return body
  }
  return packed
}

/** Longer bodies can qualify for shorter signatures. Keep the original and
 * previous winners in ascending size order so sharing compares complete URLs.
 * Only pass original for an already decoded, clean, unprotected binary batch. */
export async function encodeReviewedBatch(batch: Batch, original?: string, messageLimit = 0) {
  if (original && !canOptimize(batch.txs)) return { encoded: original, alternates: [] as string[] }
  async function select(pair?: EncodingPair) {
    const { packed, baseline } = pair?.[0] ?? compressV3(batch)
    const options = candidates(packed, pair?.[1] ?? compressV4(batch))
    if (original) options.unshift(original)
    const limit = batch.signing === 'link' ? messageLimit : 0
    if (Math.ceil(baseline.length * 4 / 3) < limit) options.push(base64url(baseline))
    const checked: string[] = []
    for (const body of options.sort((a, b) => a.length - b.length)) {
      if (checked.length && body.length >= limit) break
      if (body.length === checked.at(-1)?.length) continue
      if (body === original || await checkedEncoding(batch, body).catch(() => false)) checked.push(body)
      else if (pair) throw new Error('Invalid worker output')
    }
    if (!checked.length) throw new Error('The link does not match the reviewed transactions')
    const [encoded, ...alternates] = checked
    return { encoded, alternates }
  }
  const job = parallelEncodings(batch)
  if (job) {
    const pair = await job
    if (pair) try { return await select(pair) } catch { /* Recompute locally if either trial failed verification. */ }
  }
  try { return await select() } catch (e) {
    if (original) return { encoded: original, alternates: [] }
    throw e
  }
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
  const room = { left: MAX_DATA }, rebuilt = { left: MAX_DATA }, restored = new Map<string, Hex>()
  const np = r.int()
  checkCount(np)
  for (let n = np; n > 0; n--) payloads.push(getPayload(r, room))
  const count = r.int()
  checkCount(count)
  for (let n = count; n > 0; n--) {
    const chainId = r.int(), own = r.take(20), nonce = r.int(), index = r.int(), p = payloads[index]
    if (!p) throw new Error('Bad payload')
    // Charge every row its full length even if its immutable calldata can be shared.
    spend(rebuilt, p.data.length)
    const safe = getAddress(bytesToHex(own)), key = p.at.length ? index + ':' + safe : String(index)
    let data = restored.get(key)
    if (data === undefined) {
      const bytes = p.at.length ? p.data.slice() : p.data
      for (const o of p.at) bytes.set(own, o)
      restored.set(key, data = hex(bytes))
    }
    txs.push({ chainId, safe, nonce, to: p.self ? safe : getAddress(bytesToHex(p.to)), value: p.value.toString(), data, operation: p.op })
  }
  if (!r.end()) throw new Error('Not a Safe Sync link')
  return { title, created, labels, src: src ? JSON.parse(src) : null, txs, ...(mode === 'service' ? {} : { signing: mode }) }
}

export async function decodeBatch(s: string): Promise<Batch> {
  return (await decodeLink(s)).batch
}

/** Only links from the old JSON formats need repacking before sharing. */
export async function decodeLink(s: string): Promise<{ batch: Batch; legacy: boolean }> {
  const bytes = await inflate(s)
  if (bytes[0] === 3) return { batch: validateBatch(readBatch(bytes)), legacy: false }
  if (bytes[0] === 4) return { batch: validateBatch(readCompact(bytes)), legacy: false }
  if (bytes[0] !== 0x7b) throw new Error('Unsupported batch version') // versions 1 and 2 are JSON: {
  const j: Packed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (j.v !== 1 && j.v !== 2) throw new Error('Unsupported batch version')
  // Unknown modes fail closed: never fall back to the Safe service for a batch meant to stay off it.
  if (j.v === 1 ? j.m !== undefined : j.m !== 'link' && j.m !== 'onchain') throw new Error('Unsupported signing mode')
  if (!Array.isArray(j.p) || !Array.isArray(j.t)) throw new Error('Bad payload')
  checkCount(j.p.length); checkCount(j.t.length)
  const room = { left: MAX_DATA }
  const txs = j.t.map((row): Tx => {
    if (!Array.isArray(row) || row.length !== 4) throw new Error('Bad transaction')
    const [chainId, safe, nonce, i] = row
    if (!index(i) || !Array.isArray(j.p[i]) || j.p[i].length !== 4 || typeof safe !== 'string') throw new Error('Bad payload')
    const [to, value, data, operation] = j.p[i], sa = getAddress(safe)
    if (operation !== 0 && operation !== 1) throw new Error('Bad operation')
    if (typeof to !== 'string' || typeof data !== 'string' || !validValue(value)) throw new Error('Bad payload')
    spend(room, Math.max(0, (data.length - 2) / 2) + 17 * (data.split('{self}').length - 1))
    const d = data.replaceAll('{self}', sa.slice(2).toLowerCase())
    return { chainId, safe: sa, nonce, to: to === 'self' ? sa : getAddress(to), value, data: d as Hex, operation }
  })
  const batch = validateBatch({ title: String(j.title ?? ''), created: j.created, labels: j.labels ?? {}, src: j.src ?? null, txs, ...(j.v === 2 ? { signing: j.m } : {}) })
  return { batch, legacy: true }
}

/**
 * The batch's full identity: its safeTxHashes in order, and for a link or on-chain batch its mode too. Signatures merge
 * only into the same identity. An ordinary link's is unchanged, so its fingerprint is too.
 */
export const batchKey = (b: Batch): Hex => keccak256(toHex(`${b.signing ? `${b.signing}:` : ''}${b.txs.map(safeTxHash).join('')}`))
/** A readable reference for the page and file names. Only the full batchKey is accepted for verification. */
export const batchId = (b: Batch) => batchKey(b).slice(2, 34).match(/.{8}/g)!.join('-')

// ---------------------------------------------------------------- review

/** One argument of a decoded call: its ABI parameter (name, type, tuple components) and its exact value as decoded. */
export type Arg = { name: string; param: AbiParameter; value: unknown }
/**
 * One call, decoded from its exact bytes only by `explain` (the called contract's verified ABI), and `from` says where
 * that ABI came from. A call to the Safe itself is no exception: owner changes also require an exact decode against
 * a verified ABI. Keep the actual target even across grouped summaries. `raw`: not decoded, so
 * only its selector, target and bytes say what it is, and `look` says why.
 */
export type Step = {
  target: Address; op: number; value: bigint; data: Hex; fn: string; args: Arg[]; raw?: Hex; from?: Origin; look?: Look
  mutability?: AbiFunction['stateMutability']
  // The original argument stays intact for Raw and the technical view. Only the summary replaces it with its calls.
  nested?: { index: number; calls: Step[] }
  nestedError?: string
  predictedAddress?: Address
  allowFailure?: boolean
}
/** What a contract's call does, as far as is known here now (see verified.ts): pure, it looks nothing up. */
export type Explainer = (to: Address, data: Hex, op?: number) => Explained

const argsOf = (fn: AbiFunction, values: readonly unknown[]): Arg[] => fn.inputs.map((param, i) => ({ name: param.name || `arg${i}`, param, value: values[i] }))
const NOT_LOOKED_UP: Look = { state: 'idle', why: 'Not looked up on Sourcify yet' }

const IMMUTABLE_CREATE2_FACTORY = '0x0000000000FFe8B47B3e2130213B802212439497'

type InnerCall = Call & { operation?: number; allowFailure?: boolean }
const NESTED_DEPTH = 4, NESTED_CALLS = 128

/** Only recognized, exactly decoded wrappers give us a context for the bytes. A selector, an argument
 * name or a nearby address alone never does. In multicall(bytes[]) the context is the same ABI. */
function innerCalls(to: Address, data: Hex, fn: AbiFunction, args: readonly unknown[]): { index: number; calls: InnerCall[] } | undefined {
  if (!fn.inputs.some(i => i.type === 'bytes' || i.type === 'bytes[]' || i.type === 'tuple[]')) return
  const index = args.length - 1
  switch (toFunctionSignature(fn)) {
    case 'multicall(bytes[])':
    case 'multicall(uint256,bytes[])':
    case 'multicall(bytes32,bytes[])':
      return { index, calls: (args[index] as Hex[]).map(data => ({ to, value: 0n, data })) }
    case 'multiSend(bytes)':
      // An ordinary multiSend(0x) has no children. The outer Safe delegatecall has stricter rules.
      if (args[0] !== '0x' && MULTISEND_SET.has(to.toLowerCase())) return { index: 0, calls: unpackMultiSend(data) }
      return
    case 'execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)':
    case 'execTransactionFromModule(address,uint256,bytes,uint8)':
    case 'execTransactionFromModuleReturnData(address,uint256,bytes,uint8)': {
      const [target, value, payload, operation] = args as readonly [Address, bigint, Hex, number]
      if (operation !== 0 && operation !== 1) throw new Error('Unknown nested operation')
      return { index: 2, calls: [{ to: target, value, data: payload, operation }] }
    }
    case 'aggregate((address,bytes)[])':
    case 'tryAggregate(bool,(address,bytes)[])':
    case 'aggregate3((address,bool,bytes)[])':
    case 'aggregate3Value((address,bool,uint256,bytes)[])': {
      const { components } = fn.inputs[index] as { components: readonly AbiParameter[] }
      // viem returns positional tuples or records, depending on the ABI's component names.
      const calls = (args[index] as Record<string, unknown>[]).map(row => {
        const tuple = Array.isArray(row) ? row : components.map(c => row[c.name!])
        const target = tuple[0], payload = tuple[tuple.length - 1]
        const value = tuple.length === 4 ? tuple[2] : 0n
        const allowFailure = tuple.length >= 3 ? tuple[1] : undefined
        return { to: target as Address, value: value as bigint, data: payload as Hex, allowFailure: allowFailure as boolean | undefined }
      })
      return { index, calls }
    }
  }
}

/** Visit the whole review, including collapsed children, for lookups and their privacy choice. */
export function* allSteps(list: Step[]): Generator<Step> {
  for (const s of list) {
    yield s
    if (s.nested) yield* allSteps(s.nested.calls)
  }
}

/**
 * Human-readable steps for one transaction (a known MultiSend is unpacked, exactly or not at all). Every call with
 * calldata, the Safe's own included, is decoded only through `explain`; without it none is.
 */
export function describe(tx: Pick<Tx, 'to' | 'value' | 'data' | 'operation' | 'safe'>, explain?: Explainer): Step[] {
  let remaining = NESTED_CALLS
  const step = (to: Address, value: bigint, data: Hex, op: number, depth = 0): Step => {
    const at = { target: to, op, value, data }
    if (data === '0x') return { ...at, fn: value ? 'send native' : '(empty call)', args: [] }
    const e = explain?.(to, data, op) ?? NOT_LOOKED_UP
    if (!('fn' in e)) return { ...at, fn: `unknown ${data.slice(0, 10)}`, args: [], raw: data, look: e }
    const s: Step = { ...at, fn: e.fn.name, mutability: e.fn.stateMutability, args: argsOf(e.fn, e.args), from: e.from }
    // This factory passes the salt and initialization code through unchanged. A delegatecall
    // would execute CREATE2 in another account's context, even with the same verified ABI.
    if (op === 0 && same(to, IMMUTABLE_CREATE2_FACTORY) && !e.from.impl && toFunctionSignature(e.fn) === 'safeCreate2(bytes32,bytes)') {
      const [salt, bytecode] = e.args as readonly [Hex, Hex]
      s.predictedAddress = getCreate2Address({ from: to, salt, bytecode })
    }
    let inner
    try { inner = innerCalls(to, data, e.fn, e.args) } catch {
      s.nestedError = 'Invalid nested calls. Check Raw.'
      return s
    }
    if (!inner?.calls.length) return s
    // Never present a prefix as the complete group. Reserve space for siblings before descending.
    if (depth >= NESTED_DEPTH || inner.calls.length > remaining) {
      s.nestedError = 'Nested call limit reached. Check Raw.'
      return s
    }
    remaining -= inner.calls.length
    const calls = inner.calls.map(c => {
      const child = step(c.to, c.value, c.data, c.operation ?? 0, depth + 1)
      if (c.allowFailure !== undefined) child.allowFailure = c.allowFailure
      return child
    })
    s.nested = { index: inner.index, calls }
    return s
  }
  if (tx.operation === 1 && MULTISEND_SET.has(tx.to.toLowerCase())) {
    try { return unpackMultiSend(tx.data).map(c => step(c.to, c.value, c.data, c.operation)) } catch {
      // A MultiSend whose bytes don't split cleanly into calls: shown whole, undecoded, never as a partial list.
      return [{ target: tx.to, op: 1, value: BigInt(tx.value), data: tx.data, fn: `unknown ${tx.data.slice(0, 10)}`, args: [], raw: tx.data }]
    }
  }
  return [step(tx.to, BigInt(tx.value), tx.data, tx.operation)]
}

/** Choosing a nonce needs only a slot. Display and bulk actions require the full verified queue entry. */
type Slot = { nonce: number; safeTxHash: Hex }
export type Queued = Tx & Slot & { payload: string; signers: Address[] }
/** After everything queued, or the safeTxHash of the one queued transaction to replace. */
export type NonceChoice = 'after' | Hex
/**
 * The nonce for `tx` (built at the Safe's on-chain nonce), given what's already queued for the Safe. The same transaction
 * already queued keeps its nonce, so its signatures count. Otherwise nothing is replaced unless chosen: 'after' goes after
 * the last queued transaction, and a queued transaction's hash takes that one's nonce and competes with it, leaving the
 * rest of the queue where it is. A choice that's no longer queued is 'after'.
 */
export function pickNonce(tx: Tx, queue: Slot[], choice: NonceChoice): { nonce: number; same?: true } {
  const candidates = new Map<number, Hex>()
  for (const q of queue) {
    if (!(q.nonce >= tx.nonce)) continue
    let hash = candidates.get(q.nonce)
    if (!hash) candidates.set(q.nonce, hash = safeTxHash({ ...tx, nonce: q.nonce }))
    if (q.safeTxHash.toLowerCase() === hash) return { nonce: q.nonce, same: true }
  }
  return { nonce: replacementNonce(tx.nonce, queue, choice) }
}

/** Once pickNonce has ruled out an exact match, changing a choice doesn't change that payload or queue. */
export function replacementNonce(current: number, queue: Slot[], choice: NonceChoice): number {
  const wanted = choice.toLowerCase()
  let after = current
  for (const q of queue) if (q.nonce >= current) {
    if (choice !== 'after' && q.safeTxHash.toLowerCase() === wanted) return q.nonce
    after = Math.max(after, q.nonce + 1)
  }
  return after
}

/** Grouping key: identical payloads up to the Safe's own address. */
export const payloadKey = (tx: Tx) => JSON.stringify([same(tx.to, tx.safe) ? 'self' : tx.to.toLowerCase(), tx.value, withSelf(tx.data, tx.safe).toLowerCase(), tx.operation])

export const short = (s: string, n = 12) => (s.length > n ? `${s.slice(0, Math.ceil(n / 2))}…${s.slice(-(Math.floor(n / 2) - 2))}` : s)
export const msg = (e: any): string => e?.shortMessage ?? e?.details ?? e?.message ?? String(e)
