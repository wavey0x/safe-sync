// The two signing modes without a Safe service, on real local Safes: the simple sandbox's 2-of-2 Safe on three local
// chains, one of them made 3-of-3. Signatures come back in independent signed links and are merged with the app's own
// functions; on-chain approvals are read from the Safe; executions count only on the Safe's own event. The mock Safe
// service logs every request, and none may arrive. The batch-format tests don't need anvil; the rest do.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { concat, createWalletClient, encodeFunctionData, http, keccak256, pad, publicActions, toHex, type Address, type Hex } from 'viem'
import {
  batchId, batchKey, client, config, decodeBatch, encodeBatch, execData, executedAt, executionOutcome, MAX_LINK, normalizeSig, pack, packSigs, parseActions, prepareTarget, readSafe,
  SAFE_ABI, safeTxHash, unpack, walletTypedData, ZERO, type Batch, type Tx,
} from '../src/safe'
import * as svc from '../src/service'
import { approvals, approveData, approvedSig, BUNDLE, encodeSigs, fileText, findSigned, keepOwners, MAX_ITEMS, MAX_SIGS, mergeSigs, readFile, signaturesFor, type Held, type Merge, type Proof } from '../src/sharing'
import { ACCOUNTS, SIMPLE_CHAIN_IDS, startSandbox, type Sandbox } from './sandbox'

type Account = (typeof ACCOUNTS)[number]
const [A0, A1, , , A4, OUTSIDER, EXECUTOR] = ACCOUNTS // A0 and A1 own the simple sandbox's Safe; A4 joins it on one chain
const SAFE = '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address
const tx = (chainId: number, nonce = 0): Tx => ({ chainId, safe: SAFE, nonce, to: SAFE, value: '0', data: '0x', operation: 0 })
const base: Batch = { title: 'T', created: 1, txs: [tx(1), tx(10)], labels: {}, src: null }

test('an ordinary link keeps its version 1 format and fingerprint; a link or on-chain batch carries its mode in a version 2 header', async () => {
  const plain = await encodeBatch(base)
  expect(JSON.parse(await unpack(plain))).toMatchObject({ v: 1 })
  expect(JSON.parse(await unpack(plain)).m).toBeUndefined()
  expect('signing' in (await decodeBatch(plain))).toBe(false)
  // The fingerprint an ordinary link has always had.
  expect(batchId(base)).toBe(keccak256(toHex(base.txs.map(safeTxHash).join(''))).slice(2, 10).replace(/(.{4})/, '$1-'))
  const ids = [batchId(base)]
  for (const signing of ['link', 'onchain'] as const) {
    const b = { ...base, signing }, s = await encodeBatch(b)
    // Version 2: a version that only reads version 1 refuses it rather than treat it as an ordinary link.
    expect(JSON.parse(await unpack(s))).toMatchObject({ v: 2, m: signing })
    expect(await decodeBatch(s)).toEqual(b)
    ids.push(batchId(b))
  }
  expect(new Set(ids).size).toBe(3) // the same transactions collected another way are another batch
  // Unknown modes and versions fail closed.
  const crafted = (head: object) => pack(JSON.stringify({ ...head, title: '', created: 0, labels: {}, src: null, p: [], t: [] }))
  await expect(decodeBatch(await crafted({ v: 2, m: 'service' }))).rejects.toThrow('Unsupported signing mode')
  await expect(decodeBatch(await crafted({ v: 2, m: 'telepathy' }))).rejects.toThrow('Unsupported signing mode')
  await expect(decodeBatch(await crafted({ v: 2 }))).rejects.toThrow('Unsupported signing mode')
  await expect(decodeBatch(await crafted({ v: 3, m: 'link' }))).rejects.toThrow('Unsupported batch version')
})

test('what a link or a paste may hold is bounded', async () => {
  // A small link that would inflate past the limit is refused, as is a long or malformed one.
  const bomb = await pack(JSON.stringify({ v: 1, pad: '0'.repeat(MAX_LINK + 10) }))
  expect(bomb.length).toBeLessThan(10_000)
  await expect(unpack(bomb)).rejects.toThrow('Too long')
  await expect(unpack('A'.repeat(MAX_LINK + 1))).rejects.toThrow('Not a Safe Sync link')
  await expect(unpack('not+base64/url')).rejects.toThrow('Not a Safe Sync link')
  expect(() => findSigned(Array.from({ length: MAX_ITEMS + 1 }, () => `${BUNDLE}AAAA`).join('\n'))).toThrow(`At most ${MAX_ITEMS}`)
  expect(() => findSigned('x'.repeat(MAX_LINK * 4 + 1))).toThrow('too much')
  const link = { ...base, signing: 'link' as const }
  const many = await pack(JSON.stringify({ k: batchKey(link), s: Array.from({ length: MAX_SIGS + 1 }, () => [0, `0x${'11'.repeat(65)}`]) }))
  await expect(signaturesFor(link, { sigs: many })).rejects.toThrow('not readable')
})

test('the same batch and signatures make the same link in any order; a signer who signed twice keeps one signature, the same everywhere', async () => {
  const b: Batch = { ...base, signing: 'link' }, hashes = b.txs.map(safeTxHash), owners = [[A0.address, A1.address], [A0.address, A1.address]]
  const proof = async (i: number, who: Account, how = sign): Promise<[number, Hex]> => [i, await how(b.txs[i], who)]
  const all = [await proof(0, A0), await proof(0, A1), await proof(1, A1), await proof(1, A0), await proof(1, A0, ethSign)]
  const linkOf = async (order: [number, Hex][]) => {
    const held: Held[] = b.txs.map(() => new Map())
    for (const x of order) await mergeSigs(hashes, owners, held, [x]) // one at a time, as they arrive
    return encodeSigs(b, held.flatMap((h, i) => [...h.values()].map(x => ({ i, ...x }))))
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
  for (const bad of [spell(bytes.slice(0, -67)), spell(bytes.slice(0, -1)), spell(new Uint8Array([...bytes, 0])), one.slice(0, -1)]) {
    await expect(signaturesFor(b, { sigs: bad })).rejects.toThrow('not readable')
  }
  const head = new Uint8Array(35); head.set([0xa1, (MAX_SIGS + 1) >> 8, (MAX_SIGS + 1) & 0xff])
  await expect(signaturesFor(b, { sigs: spell(head) })).rejects.toThrow('not readable')
  expect(() => encodeSigs(b, Array.from({ length: MAX_SIGS + 1 }, () => ({ i: 0, owner: A0.address, sig: all[0][1] })))).toThrow()
  // A signed link in the earlier format (compressed JSON) still reads.
  expect(await signaturesFor(b, { sigs: await pack(JSON.stringify({ k: batchKey(b), s: [all[0]] })) })).toEqual([all[0]])

  // A batch file: the header line, then the signed link; anything else, or cut short, is refused.
  const url = `https://app.example/#${await encodeBatch(b)}.${one}`, [batch, sigs] = url.split('#')[1].split('.')
  expect(readFile(fileText(url))).toEqual({ batch, sigs })
  expect(readFile(fileText(url.split('.').slice(0, -1).join('.').replace(/\.$/, '')))).toEqual({ batch: url.split('#')[1].split('.')[0], sigs: undefined })
  expect(() => readFile(url)).toThrow('Not a Safe Sync batch file')
  expect(() => readFile(`${fileText(url)}more\n`)).toThrow('cut off or damaged')
  expect(() => readFile('Safe Sync signed batch v1\n')).toThrow('cut off or damaged')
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
  for (const item of findSigned(text)) out.push(await mergeSigs(b.txs.map(safeTxHash), owners, held, await signaturesFor(b, item)))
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
  expect(await executedAt(chainId, safe, nonce, 0)).toEqual({ hash: failed, ok: false })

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
