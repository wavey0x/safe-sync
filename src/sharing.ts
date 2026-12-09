// The two ways to collect approvals without a Safe service. Nothing here talks to one.
//   link:    each signer's EIP-712 signature travels after the link's #, and anyone merges the links they get.
//   onchain: each owner calls approveHash on the Safe, and the Safe's own approvedHashes is the count.
import { bytesToHex, concat, encodeFunctionData, hexToBytes, pad, parseAbi, type Address, type Hex } from 'viem'
import { base64url, batchId, batchKey, client, decodeBatch, MAX_LINK, safeTxHash, sigOwner, unpack, type Batch } from './safe'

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

// ---- raw signatures, for signers and tools that pass a Safe signature around on its own
//
// A raw signature is the ordinary Safe owner signature: 0x and 130 hex digits (r, s, v), v 27/28 for a signed hash or
// 31/32 for eth_sign. On a line of its own it says nothing about which transaction it's for, so it's matched by
// recovering it over each transaction's safeTxHash, and only once every one of them has its Safe's owners read: it
// binds where it recovers to a current owner, for exactly one safeTxHash (identical transactions share one, and all
// take it). A line `0x<safeTxHash> 0x<signature>` carries its own binding instead: it goes to every row with that hash
// with no search, and waits for an owner check like a signed link's. What Copy signatures writes (rawSignatureText)
// reads back to the same signatures.

/** One raw signature found in a paste: lowercase, Safe's form; `hash` if it came with its safeTxHash; `line` from 1. */
export type RawSig = { sig: Hex; hash?: Hex; line: number }
/** At most this many recoveries to match raw signatures without their safeTxHash: bare signatures × transactions. */
export const MAX_MATCH = 2000
/** An unsigned link's batch is at least this long (the shortest Safe Sync makes is over 100): `#readme`, `#2` and a diff's anchor aren't links. */
const MIN_BATCH = 80
const HEX = /^0x[0-9a-fA-F]*$/, SIG_DIGITS = 130, HASH_DIGITS = 64
const USE_LINK = 'Ask the signer to use Copy link'
const short = (s: string) => (s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s)

/** Why a 65-byte signature can't be used, if it can't: only an owner's ECDSA signature proves anything on its own. */
function vProblem(sig: string): string | undefined {
  const v = parseInt(sig.slice(-2), 16)
  if (v === 0) return `${short(sig)} ends in v = 0, a contract-signature marker, not a signature. ${USE_LINK}`
  if (v === 1) return `${short(sig)} ends in v = 1, an approved-hash marker, not a signature. ${USE_LINK}`
  if (![27, 28, 31, 32].includes(v)) return `${short(sig)} ends in v = ${v}, not a Safe owner signature. ${USE_LINK}`
}

// After a link, chat and markdown may close it (`(…#x).`, `<…#x>`, `"…#x",`): closing marks, then one punctuation
// mark; or one punctuation mark other than a period, which would read as an empty signatures part.
const WRAP = /^(?:[)\]}>"'`*]+[.,;:!?]?|[,;:!?])?$/
const FRAGMENT = /^#([A-Za-z0-9_-]+)(\.[A-Za-z0-9_-]*)?(.*)$/
type Found = { item: SignedItem } | { cut: true } | { extra: string }
/**
 * The Safe Sync link in one word, if it has one: a signed or unsigned link (from its #) or a signatures bundle. What
 * comes before it is ignored (the page never goes there); what comes after must be wrapping only, so a link cut short
 * (`#batch.`) or run on (`#batch.sigs.more`, `#batch.sigs!more`) is refused rather than read as some part of itself.
 */
function linkIn(w: string): Found | undefined {
  const bundle = w.indexOf(BUNDLE)
  if (bundle >= 0) {
    const [, sigs, tail] = /^([A-Za-z0-9_-]*)(.*)$/.exec(w.slice(bundle + BUNDLE.length))!
    if (!sigs) return { cut: true }
    return WRAP.test(tail) ? { item: { sigs } } : { extra: tail }
  }
  const hash = w.indexOf('#')
  const m = hash < 0 ? null : FRAGMENT.exec(w.slice(hash))
  if (!m) return undefined
  const [, batch, dot, tail] = m
  const sigs = dot?.slice(1)
  if (batch.length < MIN_BATCH && !sigs) return undefined // an anchor or a number: `#readme`, `#2.`
  if (sigs === '') return { cut: true }
  if (!WRAP.test(tail)) return { extra: tail }
  return { item: sigs === undefined ? { batch } : { batch, sigs } }
}

/**
 * What a paste holds: Safe Sync links, signed (batch and signatures) or not (the batch alone, to check it's this one),
 * as whole links or from the # on; signature bundles (`safesync-link-sigs:`, from earlier versions); and raw signatures,
 * all of them together as one item. Text is read in whitespace-separated words, so nothing inside a link is taken for
 * a signature. Throws, saying which line, for a link cut short or run on, and for hex that looks meant as a signature
 * and isn't one: cut short, run on, stuck to other text, a safeTxHash without its signature, or a marker.
 */
export type SignedItem = { batch?: string; sigs?: string; raw?: RawSig[] }
export const BUNDLE = 'safesync-link-sigs:'
export function findSigned(text: string): SignedItem[] {
  if (text.length > MAX_FILE) throw new Error('That is too much to paste at once')
  const items: SignedItem[] = [], raw: RawSig[] = [], seen = new Set<string>()
  const add = (item: SignedItem) => {
    if (items.length >= MAX_ITEMS) throw new Error(`At most ${MAX_ITEMS} links at once`)
    items.push(item)
  }
  const isHex = (w: string | undefined) => w !== undefined && HEX.test(w)
  text.split(/\r\n|\r|\n/).forEach((l, n) => {
    const words = l.split(/\s+/).filter(Boolean), line = n + 1, at = `Line ${line}`
    // A line of nothing but hex is signatures, each alone or after its safeTxHash; anything else on it is a mistake.
    const strict = words.length > 0 && words.every(isHex)
    words.forEach((w, k) => {
      const found = linkIn(w)
      if (found) {
        if ('cut' in found) throw new Error(`${at}: that link is cut off. Paste it exactly as copied`)
        if ('extra' in found) throw new Error(`${at}: that link has "${short(found.extra)}" after it. Paste it exactly as copied`)
        add(found.item)
        return
      }
      if (!isHex(w)) {
        if (/[0-9a-fA-F]{120,}/.test(w)) throw new Error(`${at}: ${short(w)} isn't a signature on its own. Paste just the 0x and 130 hex digits`)
        return
      }
      const digits = w.length - 2
      if (digits === HASH_DIGITS) {
        if (strict && words[k + 1]?.length !== SIG_DIGITS + 2) throw new Error(`${at}: the safeTxHash ${short(w)} needs its signature after it on the same line`)
        return
      }
      if (digits !== SIG_DIGITS) {
        if (strict || digits > HASH_DIGITS) throw new Error(`${at}: ${short(w)} has ${digits} hex digits, not 130. Copy the whole signature`)
        return // in a sentence: an address, a hash, a number
      }
      const bad = vProblem(w)
      if (bad) throw new Error(`${at}: ${bad}`)
      const prev = words[k - 1], prevDigits = isHex(prev) ? prev!.length - 2 : 0
      if (prevDigits > 40 && prevDigits < SIG_DIGITS && prevDigits !== HASH_DIGITS) throw new Error(`${at}: ${short(prev!)} before the signature isn't a safeTxHash (0x and 64 hex digits)`)
      const r: RawSig = { sig: w.toLowerCase() as Hex, line }
      if (prevDigits === HASH_DIGITS) r.hash = prev!.toLowerCase() as Hex
      const key = `${r.hash ?? ''}${r.sig}`
      if (seen.has(key)) return // the same line again
      seen.add(key)
      if (seen.size > MAX_SIGS) throw new Error(`At most ${MAX_SIGS} signatures at once`)
      raw.push(r)
    })
  })
  if (raw.length) add({ raw })
  return items
}

/** "Line 3" or "Lines 3, 7 and 2 more": where in a paste the raw signatures with one problem were. */
function lines(rs: RawSig[]): string {
  const ns = rs.map(r => r.line)
  return ns.length === 1 ? `Line ${ns[0]}` : `Lines ${ns.slice(0, 2).join(', ')}${ns.length > 2 ? ` and ${ns.length - 2} more` : ''}`
}
const breathe = () => new Promise<void>(r => setTimeout(r, 0))

/**
 * Raw signatures, bound to rows: those with a safeTxHash to every row with it; those without, by recovery, to the rows
 * of the one safeTxHash over which they recover to a current owner. A bare signature is matched only when every
 * distinct safeTxHash has its Safe's owners read, so a Safe that couldn't be read (or an RPC that won't answer) never
 * decides which transaction it was for. Recoveries are bounded by MAX_MATCH, and the rows signatures are bound to by
 * MAX_SIGS, however many identical rows share a hash. Everything binds or nothing does: the first problem is thrown,
 * saying which lines.
 */
async function bindRaw(b: Batch, raw: readonly RawSig[], owners?: readonly (readonly Address[] | undefined)[]): Promise<[number, Hex][]> {
  if (raw.length > MAX_SIGS) throw new Error(`At most ${MAX_SIGS} signatures at once`)
  if (owners && owners.length !== b.txs.length) throw new Error('Owners are given for each row of the batch')
  for (const r of raw) {
    let bad: string | undefined
    if (!/^0x[0-9a-f]{130}$/.test(r.sig)) bad = `${short(r.sig)} isn't a signature`
    else if (r.hash !== undefined && !/^0x[0-9a-f]{64}$/.test(r.hash)) bad = `${short(r.hash)} isn't a safeTxHash`
    else bad = vProblem(r.sig)
    if (bad) throw new Error(`Line ${r.line}: ${bad}`)
  }
  // Each distinct safeTxHash and its rows: identical transactions share one.
  const rowsOf = new Map<Hex, number[]>()
  b.txs.forEach((t, i) => {
    const h = safeTxHash(t).toLowerCase() as Hex
    const rows = rowsOf.get(h)
    if (rows) rows.push(i)
    else rowsOf.set(h, [i])
  })
  const out: [number, Hex][] = [], given = new Set<string>()
  const give = (rows: readonly number[], sig: Hex) => {
    for (const i of rows) {
      const key = `${i}:${sig}`
      if (given.has(key)) continue
      if (out.length >= MAX_SIGS) throw new Error(`That binds more than ${MAX_SIGS} signatures, the most a batch holds`)
      given.add(key)
      out.push([i, sig])
    }
  }

  const elsewhere = raw.filter(r => r.hash && !rowsOf.has(r.hash))
  if (elsewhere.length) throw new Error(`${lines(elsewhere)}: that safeTxHash isn't in this batch. Check which batch it's for`)
  for (const r of raw) if (r.hash) give(rowsOf.get(r.hash)!, r.sig)

  const bare = raw.filter(r => !r.hash)
  if (!bare.length) return out
  const sets = b.txs.map((_, i) => {
    const os = owners?.[i]
    return os && new Set(os.map(o => o.toLowerCase()))
  })
  const unread = [...rowsOf.values()].some(rows => !rows.some(i => sets[i]))
  if (unread) throw new Error(`${lines(bare)}: a signature on its own can't be matched until every Safe's owners are read. ${USE_LINK}`)
  if (bare.length * rowsOf.size > MAX_MATCH) throw new Error(`${lines(bare)}: too many transactions here to match a signature on its own. ${USE_LINK}`)
  const miss: RawSig[] = [], twice: RawSig[] = []
  let work = 0
  for (const r of bare) {
    const hit: Hex[] = []
    for (const [h, rows] of rowsOf) {
      work++
      if (work % 64 === 0) await breathe() // a long match leaves the page responsive
      const who = (await sigOwner(h, r.sig).catch(() => undefined))?.toLowerCase()
      if (who && rows.some(i => sets[i]?.has(who))) hit.push(h)
    }
    if (hit.length === 1) give(rowsOf.get(hit[0])!, r.sig)
    else if (hit.length > 1) twice.push(r)
    else miss.push(r)
  }
  if (twice.length) throw new Error(`${lines(twice)}: that signature matches owners on more than one transaction. ${USE_LINK}`)
  if (miss.length) throw new Error(`${lines(miss)}: not a current owner's signature for this batch. Check which batch it's for`)
  return out
}

/**
 * The signatures one item carries for `b`, each with its row. Throws, saying why, for another batch, another mode or
 * anything unreadable. `owners`, each row's as last read (undefined: not read), match raw signatures without their
 * safeTxHash; links and hash-tagged lines don't need them, and their signatures wait for the owner check in mergeSigs.
 */
/**
 * Why a link's batch isn't this one, with its fingerprint to compare. Said outright when it holds another transaction
 * for a Safe and nonce this batch uses (a replacement): only one of the two can execute, and their signatures don't mix.
 */
function differs(b: Batch, other: Batch): string {
  const slot = (t: Batch['txs'][number]) => `${t.chainId}:${t.safe.toLowerCase()}:${t.nonce}`
  const mine = new Map(b.txs.map(t => [slot(t), safeTxHash(t)]))
  const nonces = [...new Set(other.txs.filter(t => mine.has(slot(t)) && mine.get(slot(t)) !== safeTxHash(t)).map(t => t.nonce))]
  const what = nonces.length === 1 ? `: another transaction at nonce ${nonces[0]}` : nonces.length ? ': other transactions at the same nonces' : ''
  return `That link is for a different batch (${batchId(other)})${what}`
}
export async function signaturesFor(b: Batch, item: SignedItem, owners?: readonly (readonly Address[] | undefined)[]): Promise<[number, Hex][]> {
  if (b.signing !== 'link') throw new Error('Only a batch that shares signatures by link takes them from links')
  if (item.raw !== undefined) {
    if (item.batch !== undefined || item.sigs !== undefined) throw new Error('Not readable')
    return bindRaw(b, item.raw, owners)
  }
  if (item.batch !== undefined) {
    const other = await decodeBatch(item.batch).catch(() => { throw new Error('That link is not a valid batch, or it was cut off') })
    if (other.signing !== b.signing) throw new Error('That link collects approvals another way')
    if (batchKey(other) !== batchKey(b)) throw new Error(differs(b, other))
  }
  if (item.sigs === undefined) return [] // a batch file not signed yet
  const s = await decodeSigs(item.sigs).catch(() => { throw new Error('Those signatures are not readable: was the link cut off?') })
  if (s.k !== batchKey(b)) throw new Error('Those signatures are for a different batch')
  return s.s
}

/**
 * The signatures here as raw text to copy: one signature, its 0x hex alone; more, one `0x<safeTxHash> 0x<signature>`
 * line each, so they bind without a search, before any owner is read, and the same signature on identical rows
 * travels once. One signature in a batch of more than MAX_MATCH transactions also goes with its safeTxHash, since
 * alone it couldn't be matched. One per owner per row (the lower in hex, as mergeSigs keeps), ordered by row and then
 * owner, so the same signatures always make the same text. Empty for none. findSigned and signaturesFor read it back.
 */
export function rawSignatureText(b: Batch, proofs: readonly Proof[]): string {
  if (proofs.length > MAX_SIGS) throw new Error(`More than ${MAX_SIGS} signatures`)
  const best = new Map<string, Proof>()
  for (const p of proofs) {
    const sig = p.sig.toLowerCase() as Hex
    if (!Number.isSafeInteger(p.i) || p.i < 0 || p.i >= b.txs.length || !/^0x[0-9a-f]{130}$/.test(sig) || vProblem(sig)) throw new Error('Not a signature for this batch')
    const key = `${p.i}:${p.owner.toLowerCase()}`, had = best.get(key)
    if (!had || sig < had.sig) best.set(key, { ...p, sig })
  }
  const order = (x: Proof, y: Proof) => x.i - y.i || (x.owner.toLowerCase() < y.owner.toLowerCase() ? -1 : x.owner.toLowerCase() > y.owner.toLowerCase() ? 1 : 0)
  const hashes = new Map<number, Hex>(), out = new Map<string, [Hex, Hex]>()
  for (const p of [...best.values()].sort(order)) {
    if (!hashes.has(p.i)) hashes.set(p.i, safeTxHash(b.txs[p.i]).toLowerCase() as Hex)
    const h = hashes.get(p.i)!
    if (!out.has(`${h}${p.sig}`)) out.set(`${h}${p.sig}`, [h, p.sig])
  }
  const all = [...out.values()]
  if (all.length === 1 && b.txs.length <= MAX_MATCH) return all[0][1]
  return all.map(([h, sig]) => `${h} ${sig}`).join('\n')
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
/**
 * The batch and signatures in a file's text. A file is a link that was too long to paste, so any text holding exactly one
 * Safe Sync link reads: the file Safe Sync saves, or a link someone saved by hand. Refused, saying why, otherwise.
 */
export function readFile(text: string): { batch: string; sigs?: string } {
  if (text.length > MAX_FILE) throw new Error('That file is too large to be a Safe Sync batch')
  let links: SignedItem[]
  try { links = findSigned(text).filter(i => i.batch) } catch { throw new Error('That batch file is cut off or damaged') }
  if (links.length !== 1) throw new Error(links.length ? 'That file holds more than one Safe Sync link' : 'No Safe Sync link in that file')
  return links[0].sigs === undefined ? { batch: links[0].batch! } : { batch: links[0].batch!, sigs: links[0].sigs }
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
