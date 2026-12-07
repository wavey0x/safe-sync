// The two ways to collect approvals without a Safe service. Nothing here talks to one.
//   link:    each signer's EIP-712 signature travels after the link's #, and anyone merges the links they get.
//   onchain: each owner calls approveHash on the Safe, and the Safe's own approvedHashes is the count.
import { bytesToHex, concat, encodeFunctionData, hexToBytes, pad, parseAbi, type Address, type Hex } from 'viem'
import { base64url, batchKey, client, decodeBatch, MAX_LINK, sigOwner, unpack, type Batch } from './safe'

// ---------------------------------------------------------------- signatures in links

/** At most this many signatures in one link, and this many links in one paste: far more than any real batch has. */
export const MAX_SIGS = 2000, MAX_ITEMS = 100

// A signed link is the batch's own part of the link, a dot, then the signatures, in bytes as base64url (no padding):
//   0xa1, a 2-byte count, the batch's 32-byte identity, then per signature its 2-byte row and its 65 bytes,
// ordered by row and then by the address it recovers to. The same batch and the same signatures always make the same
// link, whatever order they came in and in any browser; a link cut short or padded doesn't read.
const MAGIC = 0xa1, HEAD = 35, ENTRY = 67
export const MAX_SIG_PART = Math.ceil(((HEAD + ENTRY * MAX_SIGS) * 4) / 3)
/** One owner's signature on one row: `owner` is who it recovers to over that row's safeTxHash. */
export type Proof = { i: number; owner: Address; sig: Hex }

function unb64(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('Not readable')
  const bytes = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  if (base64url(bytes) !== s) throw new Error('Not readable') // only the one spelling each byte string has
  return bytes
}

export function encodeSigs(b: Batch, proofs: Proof[]): string {
  const sorted = [...proofs].sort((x, y) => x.i - y.i || (x.owner.toLowerCase() < y.owner.toLowerCase() ? -1 : x.owner.toLowerCase() > y.owner.toLowerCase() ? 1 : 0))
  if (sorted.length > MAX_SIGS) throw new Error(`More than ${MAX_SIGS} signatures`)
  const out = new Uint8Array(HEAD + ENTRY * sorted.length)
  out[0] = MAGIC; out[1] = sorted.length >> 8; out[2] = sorted.length & 0xff
  out.set(hexToBytes(batchKey(b)), 3)
  sorted.forEach((p, n) => { const at = HEAD + ENTRY * n; out[at] = p.i >> 8; out[at + 1] = p.i & 0xff; out.set(hexToBytes(p.sig), at + 2) })
  return base64url(out)
}

async function decodeSigs(s: string): Promise<{ k: Hex; s: [number, Hex][] }> {
  if (s.length > MAX_SIG_PART) throw new Error('Not readable')
  const bytes = unb64(s)
  if (bytes[0] !== MAGIC) return decodeOldSigs(s)
  const n = (bytes[1] << 8) | bytes[2]
  if (bytes.length < HEAD || n > MAX_SIGS || bytes.length !== HEAD + ENTRY * n) throw new Error('Not readable')
  const sigs = Array.from({ length: n }, (_, j): [number, Hex] => { const at = HEAD + ENTRY * j; return [(bytes[at] << 8) | bytes[at + 1], bytesToHex(bytes.slice(at + 2, at + ENTRY))] })
  return { k: bytesToHex(bytes.slice(3, HEAD)), s: sigs }
}
/** Signed links made before the format above: compressed JSON. Still read, never written. */
async function decodeOldSigs(s: string): Promise<{ k: Hex; s: [number, Hex][] }> {
  const j = JSON.parse(await unpack(s))
  const ok = j && /^0x[0-9a-f]{64}$/.test(j.k) && Array.isArray(j.s) && j.s.length <= MAX_SIGS
    && j.s.every((x: unknown) => Array.isArray(x) && x.length === 2 && Number.isSafeInteger(x[0]) && x[0] >= 0 && /^0x[0-9a-f]{130}$/i.test(x[1]))
  if (!ok) throw new Error('Not readable')
  return j
}

/** What a paste holds: signed links (batch and signatures) and bare signature bundles (signatures only, for long links). */
export type SignedItem = { batch?: string; sigs?: string }
export const BUNDLE = 'safesync-link-sigs:'
export function findSigned(text: string): SignedItem[] {
  if (text.length > MAX_FILE) throw new Error('That is too much to paste at once')
  const items: SignedItem[] = [
    ...[...text.matchAll(/#([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/g)].map(m => ({ batch: m[1], sigs: m[2] })),
    ...[...text.matchAll(new RegExp(`${BUNDLE}([A-Za-z0-9_-]+)`, 'g'))].map(m => ({ sigs: m[1] })),
  ]
  if (items.length > MAX_ITEMS) throw new Error(`At most ${MAX_ITEMS} links at once`)
  return items
}

/** The signatures one item carries for `b`. Throws, saying why, for another batch, another mode or anything unreadable. */
export async function signaturesFor(b: Batch, item: SignedItem): Promise<[number, Hex][]> {
  if (b.signing !== 'link') throw new Error('Only a batch that shares signatures by link takes them from links')
  if (item.batch !== undefined) {
    const other = await decodeBatch(item.batch).catch(() => { throw new Error('That link is not a valid batch, or it was cut off') })
    if (other.signing !== b.signing) throw new Error('That link collects approvals another way')
    if (batchKey(other) !== batchKey(b)) throw new Error('That link is for a different batch')
  }
  if (item.sigs === undefined) return [] // a batch file not signed yet
  const s = await decodeSigs(item.sigs).catch(() => { throw new Error('Those signatures are not readable: was the link cut off?') })
  if (s.k !== batchKey(b)) throw new Error('Those signatures are for a different batch')
  return s.s
}

/** Each row's signatures, by owner (lowercase). */
export type Held = Map<string, { owner: Address; sig: Hex }>
export type Merge = { added: Proof[]; duplicate: number; notOwner: number; invalid: number; pending: number }
/**
 * Merges signatures (row index, signature) into what each row holds: the one merge for a link opened, links pasted,
 * signatures kept in this browser and your own. Each is recovered over its own row's full safeTxHash, ECDSA only (an
 * approved-hash marker or contract signature proves nothing in a link). Where a row's owners are known, only theirs are
 * kept; where they couldn't be read, it's kept and counted as `pending`: it travels on, and counts only once the Safe
 * reads and the signer is an owner. An owner who signed one row twice keeps one signature, the lower in hex, so every
 * browser keeps the same one. `held` is changed in place.
 */
export async function mergeSigs(hashes: Hex[], owners: (readonly Address[] | undefined)[], held: Held[], sigs: [number, Hex][]): Promise<Merge> {
  const m: Merge = { added: [], duplicate: 0, notOwner: 0, invalid: 0, pending: 0 }
  for (const [i, raw] of sigs) {
    const sig = raw.toLowerCase() as Hex
    const owner = i < hashes.length && /^0x[0-9a-f]{130}$/.test(sig) ? await sigOwner(hashes[i], sig).catch(() => undefined) : undefined
    if (!owner) { m.invalid++; continue }
    const key = owner.toLowerCase()
    if (owners[i] && !owners[i]!.some(o => o.toLowerCase() === key)) { m.notOwner++; continue }
    const had = held[i].get(key)
    if (!had || sig < had.sig) held[i].set(key, { owner, sig })
    if (had) { m.duplicate++; continue }
    if (!owners[i]) m.pending++
    m.added.push({ i, owner, sig })
  }
  return m
}
/** Once a row's owners are read: the signatures of anyone who isn't one are dropped. Returns how many. */
export function keepOwners(owners: readonly Address[], held: Held): number {
  let n = 0
  for (const k of [...held.keys()]) if (!owners.some(o => o.toLowerCase() === k)) held.delete(k), n++
  return n
}

// ---- the batch file, for links too long to send or to hold in the address bar

/** A text file: this line, then the signed link. Opened in Safe Sync, or added to the same batch already open. */
export const FILE_HEAD = 'Safe Sync signed batch v1'
export const MAX_FILE = MAX_LINK * 2 + MAX_SIG_PART + 4096
export const fileText = (url: string) => `${FILE_HEAD}\n${url}\n`
/** The batch and signatures in a file's text: refused, saying why, if it isn't one or was cut off. */
export function readFile(text: string): { batch: string; sigs?: string } {
  if (text.length > MAX_FILE) throw new Error('That file is too large to be a Safe Sync batch')
  const [head, link, ...rest] = text.split(/\r?\n/)
  if (head?.trim() !== FILE_HEAD) throw new Error('Not a Safe Sync batch file')
  const m = link?.trim().match(/#([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?$/)
  if (!m || rest.some(l => l.trim())) throw new Error('That batch file is cut off or damaged')
  return { batch: m[1], sigs: m[2] }
}

// ---------------------------------------------------------------- approvals on-chain

const APPROVE_ABI = parseAbi([
  'function approveHash(bytes32 hashToApprove)',
  'function approvedHashes(address owner, bytes32 hash) view returns (uint256)',
])
export const approveData = (hash: Hex) => encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approveHash', args: [hash] })

/**
 * Which of `owners` the Safe itself says approved `hash`, every one read at the same block (at least `atLeast`, so a
 * just-confirmed approval isn't missed on a lagging RPC). Throws if any read fails: a partial read never counts.
 */
export async function approvals(chainId: number, safe: Address, hash: Hex, owners: readonly Address[], atLeast = 0n): Promise<Address[]> {
  const c = client(chainId), head = await c.getBlockNumber({ cacheTime: 0 })
  if (head < atLeast) throw new Error('The RPC is behind the approval: refresh in a moment')
  const read = await Promise.all(owners.map(o => c.readContract({ address: safe, abi: APPROVE_ABI, functionName: 'approvedHashes', args: [o, hash], blockNumber: head })))
  return owners.filter((_, i) => read[i] !== 0n)
}

/** Safe's signature entry for an owner who approved on-chain: r = owner, s = 0, v = 1. Built only from `approvals`. */
export const approvedSig = (owner: Address): Hex => concat([pad(owner), pad('0x0'), '0x01'])
