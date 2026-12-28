// The two signing modes without a Safe service, on real local Safes: the simple sandbox's 2-of-2 Safe on three local
// chains, one of them made 3-of-3. Signatures come back in independent signed links and are merged with the app's own
// functions; on-chain approvals are read from the Safe; executions count only on the Safe's own event. The mock Safe
// service logs every request, and none may arrive. The batch-format tests don't need anvil; the rest do.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { concat, createWalletClient, encodeFunctionData, http, keccak256, pad, publicActions, toHex, type Address, type Hex } from 'viem'
import {
  batchId, batchKey, client, config, decodeBatch, decodeLink, encodeBatch, execData, executedAt, executionOutcome, MAX_LINK, normalizeSig, pack, packMultiSend, packSigs, parseActions, prepareTarget, readSafe,
  SAFE_ABI, safeTxHash, sigOwner, unpack, walletTypedData, ZERO, type Batch, type Tx,
} from '../src/safe'
import * as svc from '../src/service'
import {
  approvals, approveData, approvedSig, BUNDLE, encodeSigs, fileText, findSigned, keepOwners, MAX_FILE, MAX_ITEMS, MAX_MATCH, MAX_SIGS, mergeSigs, rawSignatureText, readFile, signaturesFor,
  type Held, type Merge, type Proof,
} from '../src/sharing'
import { ACCOUNTS, SIMPLE_CHAIN_IDS, startSandbox, type Sandbox } from './sandbox'

type Account = (typeof ACCOUNTS)[number]
const [A0, A1, , , A4, OUTSIDER, EXECUTOR] = ACCOUNTS // A0 and A1 own the simple sandbox's Safe; A4 joins it on one chain
const SAFE = '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address
const tx = (chainId: number, nonce = 0): Tx => ({ chainId, safe: SAFE, nonce, to: SAFE, value: '0', data: '0x', operation: 0 })
// As the app makes one: a title, the time, and the little of the draft its transactions don't say.
const base: Batch = { title: 'Transactions on 2 Safes', created: 1_797_000_000_000, txs: [tx(1), tx(10)], labels: {}, src: { mode: 'replicate' } }
/** A link's bytes, and bytes as a link: what a link holds, and how a damaged one is refused. */
const linkBytes = (s: string) => new Uint8Array(inflateRawSync(Buffer.from(s, 'base64url')))
const asLink = (b: Uint8Array) => deflateRawSync(b).toString('base64url')
/** The link versions 1 and 2 made: compressed JSON, each distinct payload once, the Safe's own address as {self}. Links like it are still out there. */
function earlier(b: Batch): Promise<string> {
  const p: [string, string, string, number][] = [], keys: string[] = []
  const t = b.txs.map(x => {
    const payload: [string, string, string, number] = [x.to === x.safe ? 'self' : x.to, x.value, x.data.replaceAll(x.safe.slice(2).toLowerCase(), '{self}'), x.operation], key = JSON.stringify(payload)
    if (!keys.includes(key)) { keys.push(key); p.push(payload) }
    return [x.chainId, x.safe, x.nonce, keys.indexOf(key)]
  })
  return pack(JSON.stringify({ v: b.signing ? 2 : 1, ...(b.signing ? { m: b.signing } : {}), title: b.title, created: b.created, labels: b.labels, src: b.src, p, t }))
}

test('hash reuse is limited to frozen transactions, and a nonce or payload change always gets its own hash', () => {
  const draft = tx(1), frozen = Object.freeze({ ...draft })
  const first = safeTxHash(draft)
  expect(safeTxHash(frozen)).toBe(first)
  draft.nonce++
  const second = safeTxHash(draft)
  expect(second).not.toBe(first)
  expect(second).toBe(safeTxHash({ ...frozen, nonce: draft.nonce }))
  draft.data = '0x1234'
  expect(safeTxHash(draft)).not.toBe(second)
  expect(safeTxHash(frozen)).toBe(first)
})

test('a link is packed bytes with its signing mode in its header; the JSON links of versions 1 and 2 still open, as the same batch with the same fingerprint', async () => {
  const plain = await encodeBatch(base)
  expect([...linkBytes(plain).slice(0, 2)]).toEqual([3, 0]) // version 3, the Safe service
  expect(await decodeBatch(plain)).toEqual(base)
  expect(await decodeLink(plain)).toEqual({ batch: base, legacy: false })
  expect('signing' in (await decodeBatch(plain))).toBe(false)
  // The original batch key with a longer reference on screen.
  expect(batchId(base)).toBe(keccak256(toHex(base.txs.map(safeTxHash).join(''))).slice(2, 34).match(/.{8}/g)!.join('-'))
  const ids = [batchId(base)]
  for (const [m, signing] of [[1, 'link'], [2, 'onchain']] as const) {
    const b = { ...base, signing }, s = await encodeBatch(b)
    expect([...linkBytes(s).slice(0, 2)]).toEqual([3, m])
    expect(await decodeBatch(s)).toEqual(b)
    ids.push(batchId(b))
  }
  expect(new Set(ids).size).toBe(3) // the same transactions collected another way are another batch
  // A link made before version 3 opens as the batch it always was, and is far longer for what it says.
  for (const b of [base, { ...base, signing: 'link' as const }, { ...base, signing: 'onchain' as const }]) {
    const old = await earlier(b), back = await decodeBatch(old)
    expect(await decodeLink(old)).toEqual({ batch: b, legacy: true })
    expect(JSON.parse(await unpack(old)).v).toBe(b.signing ? 2 : 1)
    expect(back).toEqual(b)
    expect(batchId(back)).toBe(batchId(b))
    expect((await encodeBatch(b)).length).toBeLessThan(old.length)
  }
  // Unknown modes and versions fail closed: never the Safe service for a batch meant to stay off it.
  const crafted = (head: object) => pack(JSON.stringify({ ...head, title: '', created: 0, labels: {}, src: null, p: [], t: [] }))
  await expect(decodeBatch(await crafted({ v: 2, m: 'service' }))).rejects.toThrow('Unsupported signing mode')
  await expect(decodeBatch(await crafted({ v: 2, m: 'telepathy' }))).rejects.toThrow('Unsupported signing mode')
  await expect(decodeBatch(await crafted({ v: 2 }))).rejects.toThrow('Unsupported signing mode')
  await expect(decodeBatch(await crafted({ v: 3, m: 'link' }))).rejects.toThrow('Unsupported batch version')
  const bytes = linkBytes(plain), with1 = (at: number, v: number) => { const c = bytes.slice(); c[at] = v; return asLink(c) }
  await expect(decodeBatch(with1(0, 4))).rejects.toThrow('Unsupported batch version')
  await expect(decodeBatch(with1(1, 3))).rejects.toThrow('Unsupported signing mode')
  // Cut short or run on by a byte, it isn't read as whatever part of it was whole.
  await expect(decodeBatch(asLink(bytes.slice(0, -1)))).rejects.toThrow('Cut off')
  await expect(decodeBatch(asLink(new Uint8Array([...bytes, 0])))).rejects.toThrow('Not a Safe Sync link')
})

test('what a link or a paste may hold is bounded', async () => {
  // A small link that would inflate past the limit is refused, as is a long or malformed one.
  const bomb = await pack(JSON.stringify({ v: 1, pad: '0'.repeat(MAX_LINK + 10) }))
  expect(bomb.length).toBeLessThan(10_000)
  await expect(unpack(bomb)).rejects.toThrow('Too long')
  await expect(unpack('A'.repeat(MAX_LINK + 1))).rejects.toThrow('Not a Safe Sync link')
  await expect(unpack('not+base64/url')).rejects.toThrow('Not a Safe Sync link')
  // A short v3 link can reference identical data in many rows. The 4 MiB limit counts them all.
  const row: Tx = { ...tx(1), data: `0x${'ab'.repeat(64 * 1024)}` }
  const full = { ...base, txs: Array.from({ length: 64 }, (_, nonce) => ({ ...row, nonce })) }
  const bytes = linkBytes(await encodeBatch(full)), rowLength = 1 + 20 + 1 + 1 // one-byte chain id, nonce and payload index
  expect(bytes[bytes.length - 64 * rowLength - 1]).toBe(64)
  bytes[bytes.length - 64 * rowLength - 1]++
  await expect(decodeBatch(asLink(new Uint8Array([...bytes, ...bytes.slice(-rowLength)])))).rejects.toThrow('Too long')
  expect(() => findSigned(Array.from({ length: MAX_ITEMS + 1 }, () => `${BUNDLE}AAAA`).join('\n'))).toThrow(`At most ${MAX_ITEMS}`)
  expect(() => findSigned('x'.repeat(MAX_LINK * 4 + 1))).toThrow('too much')
  // Raw signatures, however many, are one item among the links.
  const bundles = (n: number) => Array.from({ length: n }, () => `${BUNDLE}AAAA`).join('\n')
  expect(findSigned(`${bundles(MAX_ITEMS - 1)}\n0x${'11'.repeat(64)}1b`)).toHaveLength(MAX_ITEMS)
  expect(() => findSigned(`${bundles(MAX_ITEMS)}\n0x${'11'.repeat(64)}1b`)).toThrow(`At most ${MAX_ITEMS}`)
  const link = { ...base, signing: 'link' as const }
  const many = await pack(JSON.stringify({ k: batchKey(link), s: Array.from({ length: MAX_SIGS + 1 }, () => [0, `0x${'11'.repeat(65)}`]) }))
  await expect(signaturesFor(link, { sigs: many })).rejects.toThrow('not readable')
})

test('overlapping links reuse only exact recoveries and always recheck ownership', async () => {
  const b: Batch = { ...base, signing: 'link' }, hashes = b.txs.map(safeTxHash)
  const sig = await sign(b.txs[0], A0), held: Held[] = b.txs.map(() => new Map())
  const owners = [[A0.address], [A0.address]]
  const merge = (i: number, proof = sig) => mergeSigs(hashes, owners, held, [[i, proof]], b)
  expect((await merge(0)).added).toEqual([{ i: 0, owner: A0.address, sig }])
  expect((await merge(0)).duplicate).toBe(1)
  expect((await merge(1)).notOwner).toBe(1)
  expect((await merge(0, await sign(b.txs[0], OUTSIDER))).notOwner).toBe(1)
  expect((await merge(0, (sig.slice(0, -2) + '01') as Hex)).invalid).toBe(1)
  owners[0] = [A1.address]
  expect(keepOwners(owners[0], held[0])).toBe(1)
  expect((await merge(0)).notOwner).toBe(1)
  expect(held[0].size).toBe(0)
  owners[0] = [A0.address]
  hashes[0] = safeTxHash({ ...b.txs[0], nonce: 1 })
  expect((await merge(0)).notOwner).toBe(1)
})

test('the same batch and signatures make the same link in any order; a signer who signed twice keeps one signature, the same everywhere', async () => {
  const b: Batch = { ...base, signing: 'link' }, hashes = b.txs.map(safeTxHash), owners = [[A0.address, A1.address], [A0.address, A1.address]]
  const proof = async (i: number, who: Account, how = sign): Promise<[number, Hex]> => [i, await how(b.txs[i], who)]
  const all = [await proof(0, A0), await proof(0, A1), await proof(1, A1), await proof(1, A0), await proof(1, A0, ethSign)]
  const linkOf = async (order: [number, Hex][], budget?: number) => {
    const held: Held[] = b.txs.map(() => new Map())
    for (const x of order) await mergeSigs(hashes, owners, held, [x]) // one at a time, as they arrive
    return encodeSigs(b, held.flatMap((h, i) => [...h.values()].map(x => ({ i, ...x }))), budget)
  }
  const one = await linkOf(all)
  expect(await linkOf([...all].reverse())).toBe(one)
  expect(await linkOf([all[4], all[2], all[0], all[3], all[1]])).toBe(one)
  // A0 signed row 1 twice (typed data, and eth_sign): one of them stays, the lower, whichever came first.
  const kept = (await signaturesFor(b, { sigs: one })).filter(([i]) => i === 1).map(([, x]) => x)
  expect(kept).toHaveLength(2)
  expect(kept).toContain([all[3][1], all[4][1]].map(x => x.toLowerCase() as Hex).sort()[0])

  // Cut short by a signature or a character, a byte more or less, too many: not read.
  const bytes = Uint8Array.from(atob(one.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const spell = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  // Only drop row indices when every row has the same count and it makes the difference between a link and a file.
  const budget = 35 + 4 * 65, compact = await linkOf(all, budget)
  expect(await linkOf(all, bytes.length)).toBe(one)
  expect(await linkOf(all, budget - 1)).toBe(one)
  expect(await linkOf(all.slice(0, 2), 35 + 2 * 65)).toBe(await linkOf(all.slice(0, 2)))
  expect(compact.length).toBeLessThan(one.length)
  expect(await signaturesFor(b, { sigs: compact })).toEqual(await signaturesFor(b, { sigs: one }))
  const uneven = Uint8Array.from(atob(compact.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)).slice(0, -65)
  uneven[2] = 3
  for (const bad of [spell(uneven), compact.slice(0, -1)])
    await expect(signaturesFor(b, { sigs: bad })).rejects.toThrow('not readable')
  for (const bad of [spell(bytes.slice(0, -67)), spell(bytes.slice(0, -1)), spell(new Uint8Array([...bytes, 0])), one.slice(0, -1)]) {
    await expect(signaturesFor(b, { sigs: bad })).rejects.toThrow('not readable')
  }
  const head = new Uint8Array(35); head.set([0xa1, (MAX_SIGS + 1) >> 8, (MAX_SIGS + 1) & 0xff])
  await expect(signaturesFor(b, { sigs: spell(head) })).rejects.toThrow('not readable')
  expect(() => encodeSigs(b, Array.from({ length: MAX_SIGS + 1 }, () => ({ i: 0, owner: A0.address, sig: all[0][1] })))).toThrow()
  // A signed link in the earlier format (compressed JSON) still reads.
  expect(await signaturesFor(b, { sigs: await pack(JSON.stringify({ k: batchKey(b), s: [all[0]] })) })).toEqual([all[0]])

  // A batch file is a link too long to paste: the file Safe Sync saves, or any text holding the one link.
  const url = `https://app.example/#${await encodeBatch(b)}.${one}`, [batch, sigs] = url.split('#')[1].split('.'), unsigned = url.slice(0, url.lastIndexOf('.'))
  expect(readFile(fileText(url))).toEqual({ batch, sigs })
  expect(readFile(fileText(unsigned))).toEqual({ batch })
  expect(readFile(url)).toEqual({ batch, sigs })
  expect(readFile(`Here it is, sign when you can:\r\n\r\n<${url}>\r\n\r\nthanks`)).toEqual({ batch, sigs })
  expect(readFile(`#${batch}`)).toEqual({ batch })
  // No link, more than one, cut short or far too large: refused, saying which.
  expect(() => readFile('Safe Sync signed batch v1\n')).toThrow('No Safe Sync link in that file')
  expect(() => readFile('{"version":"1.0","chainId":"1","transactions":[]}')).toThrow('No Safe Sync link in that file')
  expect(() => readFile(`${url}\n${unsigned}`)).toThrow('more than one Safe Sync link')
  expect(() => readFile(`${unsigned}.`)).toThrow('cut off or damaged')
  expect(() => readFile(`${url}.more`)).toThrow('cut off or damaged')
  expect(() => readFile('x'.repeat(MAX_FILE + 1))).toThrow('too large')
  await expect(signaturesFor(b, readFile(fileText(url.slice(0, -40))))).rejects.toThrow('not readable')
})

test("only the Safe's own event for this hash says it executed", () => {
  const hash = keccak256('0x01'), other = keccak256('0x02'), topic = (e: string) => keccak256(toHex(`${e}(bytes32,uint256)`))
  // 1.3.0 logs the hash in the data, 1.4.1 indexes it.
  const event = (name: string, h: Hex, address: string = SAFE, indexed = false) =>
    ({ address, topics: indexed ? [topic(name), h] : [topic(name)], data: indexed ? pad('0x0') : concat([h, pad('0x0')]) })
  const outcome = (status: 'success' | 'reverted', ...logs: ReturnType<typeof event>[]) => executionOutcome({ status, logs }, SAFE, hash)
  expect(outcome('success', event('ExecutionSuccess', hash))).toBe('success')
  expect(outcome('success', event('ExecutionSuccess', hash, SAFE.toLowerCase(), true))).toBe('success')
  expect(outcome('success', event('ExecutionFailure', hash))).toBe('failure')
  expect(outcome('reverted', event('ExecutionSuccess', hash))).toBe('failure')
  // A successful outer transaction proves nothing by itself.
  expect(outcome('success')).toBe('unknown')
  expect(outcome('success', event('ExecutionSuccess', other))).toBe('unknown')
  expect(outcome('success', event('ExecutionSuccess', hash, OUTSIDER.address))).toBe('unknown')
  // Both for one hash in one transaction can't be one execution's; an event of another shape isn't the Safe's.
  expect(outcome('success', event('ExecutionFailure', hash), event('ExecutionSuccess', hash, SAFE, true))).toBe('unknown')
  expect(outcome('success', { ...event('ExecutionSuccess', hash), data: hash })).toBe('unknown')
})

// ---------------------------------------------------------------- raw signatures

const rawBatch: Batch = { ...base, signing: 'link', txs: [tx(1), tx(10), tx(1), tx(1, 1)] } // rows 0 and 2 are the same transaction
const rawHashes = rawBatch.txs.map(safeTxHash), both = rawBatch.txs.map(() => [A0.address, A1.address])
const sigOf = async (i: number, who: Account, how = sign) => (await how(rawBatch.txs[i], who)).toLowerCase() as Hex
const pairs = (xs: [number, Hex][]) => xs.map(([i, s]) => `${i}:${s.toLowerCase()}`).sort()
const proofsOf = (held: Held[]) => held.flatMap((h, i) => [...h.values()].map(x => ({ i, ...x })))

test('raw signatures copied from a batch read back exactly: one alone, more each after its safeTxHash', async () => {
  const proofs: Proof[] = []
  for (const i of rawBatch.txs.keys()) for (const who of [A0, A1]) proofs.push({ i, owner: who.address, sig: await sigOf(i, who) })
  const text = rawSignatureText(rawBatch, proofs), lines = text.split('\n')
  // Three distinct transactions, two owners each: rows 0 and 2 share a hash, so their signature travels once.
  expect(lines).toHaveLength(6)
  expect(new Set(lines).size).toBe(6)
  for (const l of lines) expect(l).toMatch(/^0x[0-9a-f]{64} 0x[0-9a-f]{130}$/)
  expect(lines.map(l => l.split(' ')[0])).toEqual([0, 0, 1, 1, 3, 3].map(i => rawHashes[i].toLowerCase()))
  expect(rawSignatureText(rawBatch, [...proofs].reverse())).toBe(text)

  // Read back: one item, every signature on its row and both identical rows, with or without any owner read.
  const items = findSigned(text), want = pairs(proofs.map(p => [p.i, p.sig]))
  expect(items).toHaveLength(1)
  expect(pairs(await signaturesFor(rawBatch, items[0]))).toEqual(want)
  expect(pairs(await signaturesFor(rawBatch, items[0], both))).toEqual(want)
  // Merged, they count where owners are read and wait where they aren't, as a signed link's do; copied again, the same text.
  const held: Held[] = rawBatch.txs.map(() => new Map())
  const m = await mergeSigs(rawHashes, [both[0], undefined, both[2], both[3]], held, await signaturesFor(rawBatch, items[0]))
  expect([m.added.length, m.duplicate, m.notOwner, m.invalid, m.pending]).toEqual([8, 0, 0, 0, 2])
  expect(rawSignatureText(rawBatch, proofsOf(held))).toBe(text)
  // Line endings, blank lines and the whole text twice change nothing.
  expect(pairs(await signaturesFor(rawBatch, findSigned(`\r\n${text.replaceAll('\n', '\r\n')}\r\n\r\n${text}\n`)[0]))).toEqual(want)
  expect(findSigned(`${text}\n${text}`)[0].raw).toHaveLength(6)

  // One signature: its hex alone. It's matched by recovering to a current owner, and both identical rows take it.
  const one = rawSignatureText(rawBatch, [proofs[0]])
  expect(one).toBe(proofs[0].sig)
  expect(pairs(await signaturesFor(rawBatch, findSigned(one)[0], both))).toEqual(pairs([[0, one as Hex], [2, one as Hex]]))
  // The same for its identical row: one signature, one line.
  expect(rawSignatureText(rawBatch, [proofs[0], { ...proofs[0], i: 2 }])).toBe(one)
  // eth_sign keeps its own v (31 or 32), and an owner who signed a row twice is copied once, the lower in hex.
  const eth = await sigOf(3, A1, ethSign)
  expect(['1f', '20']).toContain(eth.slice(-2))
  expect(await signaturesFor(rawBatch, findSigned(`  ${eth}\t`)[0], both)).toEqual([[3, eth]])
  const twice = [proofs[7], { ...proofs[7], sig: eth }]
  expect(rawSignatureText(rawBatch, twice)).toBe([proofs[7].sig, eth].sort()[0])
  expect(rawSignatureText(rawBatch, [...twice].reverse())).toBe([proofs[7].sig, eth].sort()[0])
  // A few in a message, one per line or after a word: each finds its own row.
  const note = `Here are ours:\n${proofs[1].sig}\nand mine ${eth}\nthanks`
  expect(pairs(await signaturesFor(rawBatch, findSigned(note)[0], both))).toEqual(pairs([[0, proofs[1].sig], [2, proofs[1].sig], [3, eth]]))
  expect(rawSignatureText(rawBatch, [])).toBe('')
  // What can't be copied isn't: a row this batch doesn't have, or a marker that isn't a signature.
  expect(() => rawSignatureText(rawBatch, [{ ...proofs[0], i: 4 }])).toThrow()
  expect(() => rawSignatureText(rawBatch, [{ ...proofs[0], sig: approvedSig(A0.address) }])).toThrow()
})

test('as many raw signatures as a batch holds copy and read back in one paste, past the limit on links', async () => {
  // Lines with their safeTxHash aren't recovered when read, so made-up signatures serve: distinct owners on two rows.
  const two: Batch = { ...base, signing: 'link' }
  const fake = (n: number): Proof => ({ i: n % 2, owner: `0x${(n + 1).toString(16).padStart(40, '0')}` as Address, sig: `0x${(n + 1).toString(16).padStart(128, '0')}1b` as Hex })
  const proofs = Array.from({ length: MAX_SIGS }, (_, n) => fake(n))
  expect(MAX_SIGS).toBeGreaterThan(MAX_ITEMS)
  const text = rawSignatureText(two, proofs)
  expect(text.split('\n')).toHaveLength(MAX_SIGS)
  const items = findSigned(text)
  expect(items).toHaveLength(1)
  expect(pairs(await signaturesFor(two, items[0]))).toEqual(pairs(proofs.map(p => [p.i, p.sig])))
  // One more is refused on both sides.
  expect(() => rawSignatureText(two, [...proofs, fake(MAX_SIGS)])).toThrow(`More than ${MAX_SIGS}`)
  expect(() => findSigned(rawSignatureText(two, [...proofs.slice(1), fake(MAX_SIGS)]) + `\n${rawSignatureText(two, proofs.slice(0, 2))}`)).toThrow(`At most ${MAX_SIGS} signatures`)
})

test('text that only looks like a raw signature is refused, saying where; nothing in a link is taken for one', async () => {
  const s = await sigOf(0, A0), h = rawHashes[0].toLowerCase() as Hex
  const refused: [string, string][] = [
    [s.slice(0, -2), 'has 128 hex digits, not 130'], // a byte short
    [s.slice(0, -1), 'has 129 hex digits'],
    [`${s}00`, 'has 132 hex digits'], // run on
    [`${s}${s.slice(2)}`, 'has 260 hex digits'], // two run together
    [`my signature: ${s.slice(0, -2)} thanks`, 'has 128 hex digits'], // cut short, in a sentence
    [`${s}zz`, "isn't a signature on its own"], // stuck to other text
    [`sig=${s}`, 'on its own'],
    [`"${s}",`, 'on its own'],
    [s.slice(2), 'on its own'], // no 0x
    [`https://example.com/approve/${s}`, 'on its own'], // inside a link that isn't Safe Sync's
    [h, 'needs its signature after it'], // a safeTxHash alone
    [`${h} ${h} ${s}`, 'needs its signature after it'],
    [`${h.slice(0, -1)} ${s}`, 'has 63 hex digits'], // a hash cut short before its signature
    [`for ${h.slice(0, -1)} ${s}`, "isn't a safeTxHash"],
    [`${A0.address} ${s}`, 'has 40 hex digits'], // a line of hex is signatures only
    [approvedSig(A0.address), 'v = 1, an approved-hash marker, not a signature. Ask the signer to use Copy link'],
    [concat([pad(A0.address), pad('0x41'), '0x00']), 'v = 0, a contract-signature marker'],
    [`${s.slice(0, -2)}01`, 'v = 1, an approved-hash marker'], // a wallet's recovery id isn't guessed at
    [`${s.slice(0, -2)}1d`, 'v = 29, not a Safe owner signature'],
    [`${s.slice(0, -2)}25`, 'v = 37'], // EIP-155 style
    [`one\n\nthree ${s.slice(0, -2)}`, 'Line 3: '],
  ]
  for (const [text, why] of refused) expect(() => findSigned(text), text).toThrow(why)

  // Words that aren't signatures stay words: addresses, hashes, selectors, anchors and issue numbers.
  expect(findSigned(`Signed by ${A0.address} for ${h}: call 0xa9059cbb, nonce 0x0. See https://github.com/o/r#readme and #2. Or #3.`)).toEqual([])
  // A hash before a signature in a sentence binds it; after a colon it doesn't, and the signature stands alone.
  expect(findSigned(`for ${h} ${s} from A0`)).toEqual([{ raw: [{ hash: h, sig: s, line: 1 }] }])
  expect(findSigned(`for ${h}: ${s}`)).toEqual([{ raw: [{ sig: s, line: 1 }] }])
  expect(findSigned(`${h} ${s}\n${s}\n${s.toUpperCase().replace('0X', '0x')}`)[0].raw).toHaveLength(2)

  // A signed link carries its signatures inside: whatever hex is around it in the link isn't read as raw.
  const batch = await encodeBatch(rawBatch), sigs = encodeSigs(rawBatch, [{ i: 0, owner: A0.address, sig: s }])
  expect(findSigned(`https://app.example/?ref=${s}#${batch}.${sigs}`)).toEqual([{ batch, sigs }])
  // An unsigned link, whole or from the #: checked as this batch, with nothing to add; another batch's is refused.
  for (const link of [`https://app.example/#${batch}`, `#${batch}`, `(https://app.example/#${batch}).`]) {
    const items = findSigned(link)
    expect(items).toEqual([{ batch }])
    expect(await signaturesFor(rawBatch, items[0])).toEqual([])
  }
  const unrelated = await encodeBatch({ ...rawBatch, txs: [tx(1, 9)] })
  await expect(signaturesFor(rawBatch, findSigned(`https://app.example/#${unrelated}`)[0])).rejects.toThrow(/^That link is for a different batch \([0-9a-f]{8}(?:-[0-9a-f]{8}){3}\)$/)
  // Another transaction for a Safe and nonce this batch uses (a replacement) is named as that.
  const replacement = await encodeBatch({ ...rawBatch, txs: [{ ...tx(1, 1), data: '0x01' }] })
  await expect(signaturesFor(rawBatch, findSigned(`https://app.example/#${replacement}`)[0])).rejects.toThrow(/different batch \([0-9a-f]{8}(?:-[0-9a-f]{8}){3}\): another transaction at nonce 1$/)
  const replacements = await encodeBatch({ ...rawBatch, txs: [{ ...tx(1), data: '0x01' }, { ...tx(1, 1), data: '0x01' }] })
  await expect(signaturesFor(rawBatch, findSigned(`https://app.example/#${replacements}`)[0])).rejects.toThrow('other transactions at the same nonces')
  await expect(signaturesFor(rawBatch, findSigned(`https://app.example/#${batch.slice(0, -20)}`)[0])).rejects.toThrow('not a valid batch')
  // A link and raw signatures together: each its own item.
  expect(findSigned(`https://app.example/#${batch}\n${s}`)).toEqual([{ batch }, { raw: [{ sig: s, line: 2 }] }])

  // As chat and markdown wrap a link, it reads the same.
  const url = `https://app.example/#${batch}.${sigs}`
  for (const wrapped of [`(${url}).`, `<${url}>`, `"${url}",`, `[signed](${url})`, `${url},`, `${url}!`, `**${url}**`, `'${url}';`]) {
    expect(findSigned(`Here: ${wrapped} thanks`), wrapped).toEqual([{ batch, sigs }])
  }
  expect(findSigned(`("${BUNDLE}${sigs}")`)).toEqual([{ sigs }])
  // Cut short or run on, it's refused, not read as an unsigned link or as the part that was whole.
  const broken: [string, string][] = [
    [`https://app.example/#${batch}.`, 'Line 1: that link is cut off. Paste it exactly as copied'], // an empty signatures part
    [`see #${batch}. thanks`, 'cut off'],
    [`${url}.`, 'has "." after it'], // a period straight after a link would read as one more part
    [`${url}.extra`, 'has ".extra" after it. Paste it exactly as copied'],
    [`${url}!garbage`, 'has "!garbage" after it'],
    [`${url}#${batch}`, 'after it'], // two links run together
    [`(${url}).x`, 'has ").x" after it'],
    [`${url}&utm=1`, 'has "&utm=1" after it'],
    [`ok\n${BUNDLE}`, 'Line 2: that link is cut off'],
    [`${BUNDLE}${sigs}.more`, 'has ".more" after it'],
  ]
  for (const [text, why] of broken) expect(() => findSigned(text), text).toThrow(why)
})

test('a raw signature alone binds only where it recovers to a current owner, for one safeTxHash; anything else is refused, saying why', async () => {
  const s0 = await sigOf(0, A0), s1 = await sigOf(1, A1), outsider = await sigOf(1, OUTSIDER)
  const read = (text: string, owners?: (Address[] | undefined)[], b = rawBatch) => signaturesFor(b, findSigned(text)[0], owners)
  // Another nonce, another Safe, someone who isn't an owner, an owner no longer on that Safe: nothing here takes it.
  for (const t of [tx(1, 7), { ...tx(1), safe: OUTSIDER.address }]) await expect(read(await sign(t, A0), both)).rejects.toThrow("not a current owner's signature for this batch")
  await expect(read(outsider, both)).rejects.toThrow("Line 1: not a current owner's signature for this batch. Check which batch it's for")
  await expect(read(s1, [both[0], [A0.address], both[2], both[3]])).rejects.toThrow("not a current owner's signature")
  // With its safeTxHash, a hash that isn't this batch's.
  await expect(read(`${safeTxHash(tx(1, 7))} ${s0}`, both)).rejects.toThrow("Line 1: that safeTxHash isn't in this batch")

  // Owners not read: alone, it isn't placed, and the message says what to ask for instead. That holds when the one
  // transaction it does match is read and another isn't: an unread Safe might be the one it was for.
  const waiting = "Line 1: a signature on its own can't be matched until every Safe's owners are read. Ask the signer to use Copy link"
  await expect(read(s0)).rejects.toThrow(waiting)
  await expect(read(s0, rawBatch.txs.map(() => undefined))).rejects.toThrow(waiting)
  await expect(read(s0, [both[0], undefined, both[2], both[3]])).rejects.toThrow(waiting) // a known match, an unknown other hash
  await expect(read(s0, [both[0], both[1], both[2], undefined])).rejects.toThrow(waiting)
  await expect(read(s1, [both[0], undefined, both[2], both[3]])).rejects.toThrow(waiting)
  // An identical row not read is the same transaction: its read twin vouches for the one hash they share.
  expect(pairs(await read(s0, [both[0], both[1], undefined, both[3]]))).toEqual(pairs([[0, s0], [2, s0]]))
  // With its safeTxHash it's bound already, and waits for the owner check like a signed link's.
  expect(await read(`${rawHashes[1]} ${s1}`)).toEqual([[1, s1]])
  expect(await read(`${rawHashes[1]} ${s1}`, [both[0], undefined, both[2], undefined])).toEqual([[1, s1]])
  expect(await read(`${rawHashes[1]} ${outsider}`, both)).toEqual([[1, outsider]]) // and mergeSigs counts it not an owner's

  // Everything binds or nothing does: one bad line refuses the paste, naming it.
  await expect(read(`${s0}\n${outsider}`, both)).rejects.toThrow('Line 2: ')
  await expect(read(`${s0}\n${outsider}\n${await sigOf(3, OUTSIDER)}`, both)).rejects.toThrow('Lines 2, 3: ')
  // A signature that recovers to an owner over two transactions here can't be placed.
  const shadow = (await sigOwner(rawHashes[1], s0))!
  await expect(read(s0, [both[0], [...both[1], shadow], both[2], both[3]])).rejects.toThrow('matches owners on more than one transaction. Ask the signer to use Copy link')
  // Not a link batch.
  await expect(read(s0, both, { ...rawBatch, signing: 'onchain' })).rejects.toThrow('Only a batch that shares signatures by link')
})

test('matching raw signatures is bounded: recoveries by MAX_MATCH, one signature too, and what identical rows bind by MAX_SIGS', async () => {
  const read = (text: string, b: Batch, owners?: (Address[] | undefined)[]) => signaturesFor(b, findSigned(text)[0], owners)
  const fakes = (n: number) => Array.from({ length: n }, (_, k) => `0x${(k + 1).toString(16).padStart(128, '0')}1b` as Hex)
  // Many bare signatures against many transactions: refused before any recovery. Within the budget, one finds its row.
  const wide: Batch = { ...rawBatch, txs: Array.from({ length: 50 }, (_, n) => tx(1, n)) }, wideOwners = wide.txs.map(() => [A0.address])
  await expect(read(fakes(MAX_MATCH / 50 + 1).join('\n'), wide, wideOwners)).rejects.toThrow('Lines 1, 2 and 39 more: too many transactions here to match a signature on its own. Ask the signer to use Copy link')
  const last = (await sign(wide.txs[49], A0)).toLowerCase() as Hex
  expect(await read(last, wide, wideOwners)).toEqual([[49, last]])
  // One signature against more transactions than the budget: refused too, though it is an owner's for the first.
  const huge: Batch = { ...rawBatch, txs: Array.from({ length: MAX_MATCH + 1 }, (_, n) => tx(1, n)) }, hugeOwners = huge.txs.map(() => [A0.address])
  const first = (await sign(huge.txs[0], A0)).toLowerCase() as Hex
  await expect(read(first, huge, hugeOwners)).rejects.toThrow('too many transactions here')
  // So one signature from so big a batch is copied with its safeTxHash, and reads back without any search.
  const copied = rawSignatureText(huge, [{ i: 0, owner: A0.address, sig: first }])
  expect(copied).toBe(`${safeTxHash(huge.txs[0]).toLowerCase()} ${first}`)
  expect(await read(copied, huge)).toEqual([[0, first]])

  // Identical rows take one signature each: up to MAX_SIGS rows in all, and past it refused before it's all built.
  const same = (n: number): Batch => ({ ...rawBatch, txs: Array.from({ length: n }, () => tx(1)) })
  const h = rawHashes[0].toLowerCase(), s0 = await sigOf(0, A0)
  expect(await read(`${h} ${s0}`, same(MAX_SIGS))).toHaveLength(MAX_SIGS)
  const over = `That binds more than ${MAX_SIGS} signatures, the most a batch holds`
  await expect(read(`${h} ${s0}`, same(MAX_SIGS + 1))).rejects.toThrow(over)
  await expect(read(s0, same(MAX_SIGS + 1), Array.from({ length: MAX_SIGS + 1 }, () => [A0.address]))).rejects.toThrow(over)
  // MAX_SIGS lines on a thousand identical rows would be two million: refused at the first past the limit.
  const lines = fakes(MAX_SIGS).map(s => `${h} ${s}`).join('\n')
  await expect(read(lines, same(1000))).rejects.toThrow(over)
  expect(await read(lines, same(1))).toHaveLength(MAX_SIGS)
})

// ---------------------------------------------------------------- on local chains

const enabled = !!Bun.which('anvil')
let sb: Sandbox
const wallet = (a: Account, chainId: number) => createWalletClient({ account: a, transport: http(sb.rpc[chainId]) }).extend(publicActions)
const sign = async (t: Tx, signer: Account) => {
  const p = JSON.parse(walletTypedData(t)); delete p.types.EIP712Domain
  return normalizeSig(await signer.signTypedData(p))
}
/** The same owner's proof in eth_sign form (v + 4): different bytes, the same signer. */
const ethSign = async (t: Tx, signer: Account) => {
  const s = await signer.signMessage({ message: { raw: safeTxHash(t) } })
  return `${s.slice(0, -2)}${(parseInt(s.slice(-2), 16) + 4).toString(16)}` as Hex
}
async function send(t: Tx, sigs: { owner: Address; sig: Hex }[], threshold: number, from: Account) {
  const w = wallet(from, t.chainId)
  return w.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: t.safe, data: execData(t, sigs, threshold), chain: null }) })
}
const build = async (chainIds: number[], actions: string) => (await Promise.all(chainIds.map(chainId => prepareTarget({ chainId, safe: sb.team }, parseActions(actions).actions, {}))))
  .map(p => { if (p.error || !p.tx) throw new Error(p.error ?? p.skip); return p.tx })

beforeAll(async () => {
  if (!enabled) return
  sb = await startSandbox({ simple: true, rps: 1000 })
  // The mock stands behind every chain, so a request that shouldn't happen is logged instead of failing for want of a URL.
  for (const id of sb.serviceChains) svc.config.service[id] = sb.service.url(id)
  svc.config.gapMs = 0
  // The third chain's Safe becomes 3-of-3, so two signatures don't execute it.
  const [third] = await build([SIMPLE_CHAIN_IDS[2]], `add ${A4.address}\nthreshold 3`)
  expect(executionOutcome(await send(third, await Promise.all([A0, A1].map(async o => ({ owner: o.address, sig: await sign(third, o) }))), 2, EXECUTOR), third.safe, safeTxHash(third))).toBe('success')
}, 60_000)
afterAll(() => sb?.stop())

/** What the app does with pasted text: each item checked against the batch, and its signatures merged into what's held. */
async function paste(b: Batch, owners: (Address[] | undefined)[], held: Held[], text: string): Promise<Merge[]> {
  const out: Merge[] = []
  for (const item of findSigned(text)) out.push(await mergeSigs(b.txs.map(safeTxHash), owners, held, await signaturesFor(b, item, owners)))
  return out
}
const counts = (ms: Merge[]) => ms.map(m => [m.added.length, m.duplicate, m.notOwner, m.invalid, m.pending])

test.skipIf(!enabled)('two copies of a link, signed apart and merged in either order, execute only the Safe that reached its threshold', async () => {
  const txs = await build(SIMPLE_CHAIN_IDS, sb.actions) // add two owners, on each chain
  const batch: Batch = { title: 'Add two owners', created: Date.now(), txs, labels: {}, src: null, signing: 'link' }
  const link = `https://app.example/#${await encodeBatch(batch)}`
  // Each signer opens their own copy of the link, signs every transaction and sends back a signed link.
  const signed = async (signer: Account, how = sign, at = (i: number) => i) => {
    const b = await decodeBatch(link.split('#')[1])
    return `${link}.${encodeSigs(b, await Promise.all(b.txs.map(async (t, i): Promise<Proof> => ({ i: at(i), owner: signer.address, sig: await how(t, signer) }))))}`
  }
  const fromA0 = await signed(A0), fromA1 = await signed(A1)
  const states = await Promise.all(txs.map(t => readSafe(t.chainId, t.safe))), owners = states.map(s => s.owners)
  const empty = (): Held[] => txs.map(() => new Map())

  // Either order, or both in one message: the same signatures, each owner once per Safe.
  const ab = empty(), ba = empty(), both = empty()
  expect(counts([...await paste(batch, owners, ab, fromA0), ...await paste(batch, owners, ab, fromA1)])).toEqual([[3, 0, 0, 0, 0], [3, 0, 0, 0, 0]])
  await paste(batch, owners, ba, fromA1); await paste(batch, owners, ba, fromA0)
  expect(counts(await paste(batch, owners, both, `Here's mine: ${fromA1}\nand A0's ${fromA0}`))).toEqual([[3, 0, 0, 0, 0], [3, 0, 0, 0, 0]])
  const who = (held: Held[]) => held.map(h => [...h.keys()].sort())
  expect(who(ab)).toEqual(who(ba))
  expect(who(both)).toEqual(who(ab))
  expect(who(ab)).toEqual(txs.map(() => [A0.address, A1.address].map(a => a.toLowerCase()).sort()))
  // The same signatures copied as raw text and pasted into an empty page: the same owners on the same Safes. One bare
  // signature finds its Safe by its signer.
  const fromRaw = empty()
  expect(counts(await paste(batch, owners, fromRaw, rawSignatureText(batch, ab.flatMap((h, i) => [...h.values()].map(x => ({ i, ...x }))))))).toEqual([[6, 0, 0, 0, 0]])
  expect(who(fromRaw)).toEqual(who(ab))
  expect(counts(await paste(batch, owners, empty(), await sign(txs[2], A1)))).toEqual([[1, 0, 0, 0, 0]])

  // The same link again, or the same owner's other proof, adds nothing.
  expect(counts(await paste(batch, owners, ab, fromA0))).toEqual([[0, 3, 0, 0, 0]])
  expect(counts(await paste(batch, owners, ab, await signed(A0, ethSign)))).toEqual([[0, 3, 0, 0, 0]])
  // Not an owner, a signature put on another transaction's row, an approved-hash marker: none counts.
  expect(counts(await paste(batch, owners, ab, await signed(OUTSIDER)))).toEqual([[0, 0, 3, 0, 0]])
  expect(counts(await paste(batch, owners, empty(), await signed(A0, sign, i => (i + 1) % 3)))).toEqual([[0, 0, 3, 0, 0]])
  expect(counts(await paste(batch, owners, empty(), await signed(A0, async (_, o) => approvedSig(o.address))))).toEqual([[0, 0, 0, 3, 0]])
  // A signer the Safe no longer has (as read after A1 was swapped out on the first chain) doesn't count there.
  expect(counts(await paste(batch, [owners[0].filter(o => o !== A1.address), ...owners.slice(1)], empty(), fromA1))).toEqual([[2, 0, 1, 0, 0]])
  // A Safe whose owners couldn't be read keeps what it gets, waiting for the check: carried on, not counted. Once read,
  // a signer who isn't an owner is dropped.
  const unread = empty()
  expect(counts(await paste(batch, [undefined, ...owners.slice(1)], unread, `${fromA1} ${await signed(OUTSIDER)}`))).toEqual([[3, 0, 0, 0, 1], [1, 0, 2, 0, 1]])
  expect(unread[0].size).toBe(2)
  expect(keepOwners(owners[0], unread[0])).toBe(1)
  expect([...unread[0].keys()]).toEqual([A1.address.toLowerCase()])

  // Another batch, the same batch collected another way, unreadable input: refused, saying why.
  const sigsOf = (s: string) => s.slice(s.lastIndexOf('.') + 1)
  const other = { ...batch, txs: [...txs.slice(0, 2), { ...txs[2], nonce: txs[2].nonce + 1 }] }
  await expect(paste(batch, owners, empty(), `#${await encodeBatch(other)}.${encodeSigs(other, [{ i: 0, owner: A0.address, sig: await sign(txs[0], A0) }])}`)).rejects.toThrow('different batch')
  for (const way of [{ signing: 'onchain' as const }, { signing: undefined }]) {
    const b = { ...batch, ...way }
    await expect(paste(batch, owners, empty(), `#${await encodeBatch(b)}.${sigsOf(fromA0)}`)).rejects.toThrow('collects approvals another way')
  }
  await expect(paste(batch, owners, empty(), `${BUNDLE}${encodeSigs(other, [{ i: 0, owner: A0.address, sig: await sign(txs[0], A0) }])}`)).rejects.toThrow('signatures are for a different batch')
  await expect(paste(batch, owners, empty(), `${link}.AAAA`)).rejects.toThrow('not readable')
  await expect(paste(batch, owners, empty(), `#AAAA.${sigsOf(fromA0)}`)).rejects.toThrow('not a valid batch')
  await expect(signaturesFor({ ...batch, signing: 'onchain' }, { sigs: sigsOf(fromA0) })).rejects.toThrow('Only a batch that shares signatures by link')
  // A bare bundle, for a link too long to send, merges like the link it came from.
  expect(counts(await paste(batch, owners, empty(), `${BUNDLE}${sigsOf(fromA1)}`))).toEqual([[3, 0, 0, 0, 0]])

  // A separate account executes: the two 2-of-2 Safes go through, the 3-of-3 one would revert and isn't sent.
  for (const [i, t] of txs.entries()) {
    const sigs = [...ab[i].values()]
    const data = execData(t, sigs, states[i].threshold)
    if (sigs.length < states[i].threshold) {
      await expect(client(t.chainId).call({ account: EXECUTOR.address, to: t.safe, data })).rejects.toThrow()
      expect((await readSafe(t.chainId, t.safe)).nonce).toBe(t.nonce)
      continue
    }
    const w = wallet(EXECUTOR, t.chainId), rc = await w.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: t.safe, data, chain: null }) })
    expect(executionOutcome(rc, t.safe, safeTxHash(t))).toBe('success')
    expect((await readSafe(t.chainId, t.safe)).owners).toHaveLength(4)
  }
  expect(sb.service.requests).toEqual([])
}, 60_000)

test.skipIf(!enabled)('on-chain approvals on two chains count only as each Safe reports them, and a separate account executes the one at quorum', async () => {
  const [one, two] = SIMPLE_CHAIN_IDS
  const txs = await build([one, two], 'threshold 3'), [h1, h2] = txs.map(safeTxHash)
  const owners = (await readSafe(one, sb.team)).owners // the same four on both chains, after the link test
  const approve = async (who: Account, chainId: number, hash: Hex) => {
    const w = wallet(who, chainId)
    return w.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: sb.team, data: approveData(hash), chain: null }) })
  }
  const anvil = (chainId: number, method: string, params: unknown[] = []) => wallet(A0, chainId).request({ method: method as any, params: params as any })

  // Sent isn't approved: the second chain holds its block back, and the approval counts once it's mined.
  await anvil(two, 'evm_setAutomine', [false])
  const sent = await wallet(A0, two).sendTransaction({ to: sb.team, data: approveData(h2), chain: null })
  expect(await approvals(two, sb.team, h2, owners)).toEqual([])
  await anvil(two, 'evm_mine'); await anvil(two, 'evm_setAutomine', [true])
  const rc = await wallet(A0, two).waitForTransactionReceipt({ hash: sent })
  expect(await approvals(two, sb.team, h2, owners, rc.blockNumber)).toEqual([A0.address])
  // Both owners approve on the first chain; on the second, A1 approves the first chain's hash, which isn't this one.
  await approve(A0, one, h1); await approve(A1, one, h1); await approve(A1, two, h1)
  expect((await approvals(one, sb.team, h1, owners)).sort()).toEqual([A0.address, A1.address].sort())
  expect(await approvals(two, sb.team, h2, owners)).toEqual([A0.address])
  // A non-owner can't approve, and a read from a chain that can't be reached counts nothing.
  await expect(approve(OUTSIDER, two, h2)).rejects.toThrow()
  const rpc = config.rpc[two]
  config.rpc[two] = 'http://127.0.0.1:9'
  try { await expect(approvals(two, sb.team, h2, owners)).rejects.toThrow() } finally { config.rpc[two] = rpc }
  // An approved-hash entry without the approval behind it: the Safe itself refuses it.
  const forged = execData(txs[1], [A0, A1].map(o => ({ owner: o.address, sig: approvedSig(o.address) })), 2)
  await expect(client(two).call({ account: EXECUTOR.address, to: sb.team, data: forged })).rejects.toThrow('GS025')

  // A separate account executes the first chain, with entries built only from what the Safe reported.
  const sigs = (await approvals(one, sb.team, h1, owners)).map(o => ({ owner: o, sig: approvedSig(o) }))
  expect(executionOutcome(await send(txs[0], sigs, 2, EXECUTOR), sb.team, h1)).toBe('success')
  expect((await readSafe(one, sb.team)).threshold).toBe(3)
  expect((await readSafe(two, sb.team)).nonce).toBe(txs[1].nonce)
  expect(sb.service.requests).toEqual([])
}, 60_000)

test.skipIf(!enabled)('with the Safe service off, a request fails before it leaves the browser', async () => {
  svc.config.allowed = () => false
  try { await expect(svc.queued(SIMPLE_CHAIN_IDS[0], sb.team, 0)).rejects.toThrow('The Safe service is off for this batch') }
  finally { svc.config.allowed = () => true }
  expect(sb.service.requests).toEqual([])
  // Allowed, the same request does reach it.
  await svc.queued(SIMPLE_CHAIN_IDS[0], sb.team, 0)
  expect(sb.service.requests).toHaveLength(1)
}, 60_000)

test.skipIf(!enabled)("what used a nonce, from the Safe's own events: a failure is a failure, and a nested call's event can't stand in for the Safe's", async () => {
  const chainId = SIMPLE_CHAIN_IDS[1], c = client(chainId), safe = sb.team
  const { nonce, threshold } = await readSafe(chainId, safe)
  // An execution whose call fails. Only a transaction with safeTxGas set lets it fail without reverting, so it's built by hand.
  const failing = [safe, 0n, encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold', args: [0n] }), 0, 100_000n, 0n, 0n, ZERO, ZERO] as const
  const failed = await c.readContract({ address: safe, abi: SAFE_ABI, functionName: 'getTransactionHash', args: [...failing, BigInt(nonce)] })
  const signatures = packSigs(await Promise.all([A0, A1].map(async o => ({ owner: o.address, sig: await o.sign!({ hash: failed }) }))), threshold)
  const w = wallet(EXECUTOR, chainId)
  const rc = await w.waitForTransactionReceipt({ hash: await w.writeContract({ address: safe, abi: SAFE_ABI, functionName: 'execTransaction', args: [...failing, signatures], chain: null }) })
  expect(executionOutcome(rc, safe, failed)).toBe('failure')
  expect(await executedAt(chainId, safe, nonce, 0)).toEqual({ hash: failed, ok: false, tx: rc.transactionHash })

  // A delegatecall whose code emits the Safe's own ExecutionFailure for this very hash, from inside the Safe's frame.
  const forger = '0x00000000000000000000000000000000000f0a9e' as Address
  const t: Tx = { chainId, safe, nonce: nonce + 1, to: forger, value: '0', data: '0x', operation: 1 }, hash = safeTxHash(t)
  const failure = keccak256(toHex('ExecutionFailure(bytes32,uint256)'))
  await wallet(A0, chainId).request({ method: 'anvil_setCode' as any, params: [forger, concat(['0x7f', hash, '0x7f', failure, '0x60206000a200'])] as any })
  const forged = await send(t, await Promise.all([A0, A1].map(async o => ({ owner: o.address, sig: await sign(t, o) }))), threshold, EXECUTOR)
  // The Safe's ExecutionSuccess and the forged failure for one hash in one transaction: neither outcome is claimed.
  expect(executionOutcome(forged, safe, hash)).toBe('unknown')
  expect(await executedAt(chainId, safe, nonce + 1, 0)).toBeUndefined()
  expect((await readSafe(chainId, safe)).nonce).toBe(nonce + 2)
}, 60_000)

test.skipIf(!enabled)("transactions that Safe{Wallet} executes together are each found at their nonce, unless a nested call adds an event", async () => {
  const chainId = SIMPLE_CHAIN_IDS[1], safe = sb.team, callOnly = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D' as Address
  const { nonce, threshold } = await readSafe(chainId, safe), w = wallet(EXECUTOR, chainId)
  const idle = (n: number): Tx => ({ chainId, safe, nonce: n, to: EXECUTOR.address, value: '0', data: '0x', operation: 0 })
  const call = async (t: Tx) => ({ to: safe, value: 0n, data: execData(t, await Promise.all([A0, A1].map(async o => ({ owner: o.address, sig: await sign(t, o) }))), threshold) })
  // Bulk execution: one transaction to MultiSendCallOnly, which calls execTransaction once for each.
  const together = async (txs: Tx[]) => w.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: callOnly, data: packMultiSend(await Promise.all(txs.map(call))), chain: null }) })
  const [a, b] = [idle(nonce), idle(nonce + 1)], rc = await together([a, b])
  expect([executionOutcome(rc, safe, safeTxHash(a)), executionOutcome(rc, safe, safeTxHash(b))]).toEqual(['success', 'success'])
  expect(await executedAt(chainId, safe, nonce, 0)).toEqual({ hash: safeTxHash(a), ok: true, tx: rc.transactionHash })
  expect(await executedAt(chainId, safe, nonce + 1, 0)).toEqual({ hash: safeTxHash(b), ok: true, tx: rc.transactionHash })

  // The first of two delegatecalls code that emits the Safe's ExecutionSuccess for another hash: three events for two
  // calls. Which event is whose can't be told, so neither nonce is claimed.
  const forger = '0x00000000000000000000000000000000000f0a9f' as Address, d = idle(nonce + 3), success = keccak256(toHex('ExecutionSuccess(bytes32,uint256)'))
  await wallet(A0, chainId).request({ method: 'anvil_setCode' as any, params: [forger, concat(['0x7f', safeTxHash(d), '0x7f', success, '0x60206000a200'])] as any })
  const forged = await together([{ chainId, safe, nonce: nonce + 2, to: forger, value: '0', data: '0x', operation: 1 }, d])
  expect(forged.logs.filter(l => l.address.toLowerCase() === safe.toLowerCase() && l.topics[0] === success)).toHaveLength(3)
  expect(await executedAt(chainId, safe, nonce + 2, 0)).toBeUndefined()
  expect(await executedAt(chainId, safe, nonce + 3, 0)).toBeUndefined()
  expect((await readSafe(chainId, safe)).nonce).toBe(nonce + 4)
}, 60_000)
