import { expect, test } from 'bun:test'
import { concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, getAddress, hashTypedData, keccak256, pad, parseAbi, toHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  pickNonce, settingsFrom, batchId, buildCalls, config, decodeBatch, delegateHash, delegateTypedData, describe, encodeBatch, findSafe, isStale, linesFromTx, linesFromTxBuilder,
  normalizeSig, packMultiSend, packSigs, parseActions, parseProposersPath, parseTargets, payloadKey, proposersPath, readSafe, SAFE_ABI, safeTxHash, sigOwner, staleness, txBuilderFrom,
  unpackMultiSend, walletTypedData, type Batch, type Tx,
} from '../src/safe'

// Real proposal queued in Safe{Wallet} (Transaction Builder) on 2026-10-25 for the plan's rotation example.
const ORIGINAL = '0x467947EE34aF926cF1DCac093870f613C96B1E0c' as Address
const OWNERS = ['0xe9A65fe8190fA5A4b5E277b84f0aAce686FDc174', '0x7A1057E6e9093DA9C1D4C1D049609B6889fC4c67', '0x2b47C57A4c9Fc1649B43500f4c0cDa6cF29be278', '0xDAa094A0Ed166FeDF8a0a4310f3F74a1e96F9195', '0x99BC02c239025E431D5741cC1DbA8CE77fc51CE3', '0xAF17517aCD484429fC0da2312fd1f42039592cd0', '0xc6f3aAc21d8282f166938a8B30a9Ec62De30aCcC', '0xAAc0aa431c237C2C0B5f041c8e59B3f1a43aC78F', '0x8a7dbC2824AcaC4d272289a33b255C3F1f3cdf32'] as Address[]
const DATA = '0x8d80ff0a0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000017200467947ee34af926cf1dcac093870f613c96b1e0c00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000064e318b52b000000000000000000000000daa094a0ed166fedf8a0a4310f3f74a1e96f919500000000000000000000000099bc02c239025e431d5741cc1dba8ce77fc51ce3000000000000000000000000bd0a74e51729a4d0b92742e67183c4cbc97bca9200467947ee34af926cf1dcac093870f613c96b1e0c00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000064e318b52b0000000000000000000000000000000000000000000000000000000000000001000000000000000000000000e9a65fe8190fa5a4b5e277b84f0aace686fdc1740000000000000000000000004046b37ffc36b0c723d7fc64e0c763b698d819340000000000000000000000000000' as Hex
const EXAMPLE: Tx = { chainId: 1, safe: ORIGINAL, nonce: 13, to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', value: '0', data: DATA, operation: 1 }
const NAMES = { 'winthorpe.eth': '0xBd0a74e51729a4D0B92742e67183C4cBc97bCA92' as Address }

test('reproduces the Safe{Wallet} proposal for the rotation example byte for byte, from swap lines and from the owners editor', () => {
  const state = { version: '1.3.0', owners: OWNERS, threshold: 5, nonce: 13 }
  const { actions } = parseActions('swap 0x99BC02c239025E431D5741cC1DbA8CE77fc51CE3 winthorpe.eth\n0xe9A65fe8190fA5A4b5E277b84f0aAce686FDc174 -> 0x4046B37Ffc36B0C723d7Fc64e0C763B698D81934')
  const b = buildCalls(actions, ORIGINAL, state, NAMES)
  expect(packMultiSend(b.calls)).toBe(DATA)
  expect(safeTxHash(EXAMPLE)).toBe('0x50e58d6df4e9e82b1d7adfdaed834632841a4bab3ed6a44dd8b8e7089c01029d')
  expect(b.owners[4]).toBe(NAMES['winthorpe.eth'])
  expect(b.owners[0]).toBe(getAddress('0x4046B37Ffc36B0C723d7Fc64e0C763B698D81934'))
  expect(b.threshold).toBe(5)
  // The owners editor stores a target list with its replacements instead; it must build the same calls.
  const target = OWNERS.map(o => (o === OWNERS[4] ? 'winthorpe.eth' : o === OWNERS[0] ? '0x4046B37Ffc36B0C723d7Fc64e0C763B698D81934' : o))
  const sync = { kind: 'sync' as const, owners: target, threshold: 5, replace: [[OWNERS[4], 'winthorpe.eth'], [OWNERS[0], '0x4046B37Ffc36B0C723d7Fc64e0C763B698D81934']] as [string, string][] }
  expect(packMultiSend(buildCalls([sync], ORIGINAL, state, NAMES).calls)).toBe(DATA)
})

test('wallet typed-data payload hashes to the same safeTxHash and recovers the signer', async () => {
  const p = JSON.parse(walletTypedData(EXAMPLE))
  const { EIP712Domain, ...types } = p.types
  expect(hashTypedData({ domain: p.domain, types, primaryType: 'SafeTx', message: p.message })).toBe(safeTxHash(EXAMPLE))
  const acct = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
  const sig = await acct.signTypedData({ domain: p.domain, types, primaryType: 'SafeTx', message: p.message })
  expect(await sigOwner(safeTxHash(EXAMPLE), sig)).toBe(acct.address)
  // v = 0/1 (some hardware paths) is normalised to 27/28
  const low = (sig.slice(0, -2) + (parseInt(sig.slice(-2), 16) - 27).toString(16).padStart(2, '0')) as Hex
  expect(normalizeSig(low)).toBe(sig)
  // eth_sign style (v + 4) signatures are recognised too
  const ethSign = await acct.signMessage({ message: { raw: safeTxHash(EXAMPLE) } })
  expect(await sigOwner(safeTxHash(EXAMPLE), (ethSign.slice(0, -2) + (parseInt(ethSign.slice(-2), 16) + 4).toString(16)) as Hex)).toBe(acct.address)
  // An approved-hash marker (v = 1) proves nothing off-chain, so it never counts
  expect(await sigOwner(safeTxHash(EXAMPLE), `0x${acct.address.slice(2).padStart(64, '0')}${'0'.repeat(64)}01`)).toBeUndefined()
})

test('a proposer signature is the Safe service\'s Delegate message without a chain id, and recovers the owner', async () => {
  const delegate = '0x8a7dbC2824AcaC4d272289a33b255C3F1f3cdf32' as Address, totp = 495_000
  // The service's own encoding (DelegateSignatureHelperV2 with chain_id None), written out by hand.
  const type = (s: string) => keccak256(toHex(s))
  const domain = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }], [type('EIP712Domain(string name,string version)'), type('Safe Transaction Service'), type('1.0')]))
  const struct = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], [type('Delegate(address delegateAddress,uint256 totp)'), delegate, BigInt(totp)]))
  expect(delegateHash(delegate, totp)).toBe(keccak256(concat(['0x1901', domain, struct])))
  // What the wallet is asked to sign hashes to the same, and the signature recovers to the owner who made it.
  const p = JSON.parse(delegateTypedData(delegate, totp)), { EIP712Domain, ...types } = p.types
  expect(p.domain.chainId).toBeUndefined()
  const acct = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
  const sig = await acct.signTypedData({ domain: p.domain, types, primaryType: 'Delegate', message: { ...p.message, totp: BigInt(p.message.totp) } })
  expect(await sigOwner(delegateHash(delegate, totp), sig)).toBe(acct.address)
})

test('a proposers link carries each Safe with its chains and the changes, and reads back the same', () => {
  const other = '0x7A1057E6e9093DA9C1D4C1D049609B6889fC4c67' as Address, bot = '0xdF3e18d64BC6A983f673Ab319CCaE4f1a57C7097' as Address
  const targets = [{ chainId: 1, safe: ORIGINAL }, { chainId: 8453, safe: ORIGINAL }, { chainId: 42161, safe: ORIGINAL }, { chainId: 1, safe: other }]
  expect(proposersPath(targets)).toBe(`proposers/eth,base,arb1:${ORIGINAL}/eth:${other}`)
  const changes = { add: [{ delegate: bot, label: 'Keeper / bot: v2' }], remove: [other] }
  const path = proposersPath(targets, changes)
  expect(path).toBe(`proposers/eth,base,arb1:${ORIGINAL}/eth:${other}/+${bot}:Keeper%20%2F%20bot%3A%20v2/-${other}`)
  expect(parseProposersPath(path)).toEqual({ targets, changes, errors: [] })
  // Lowercase addresses, chain ids and repeats are fine; a proposer is changed once, the first way it's named.
  const read = parseProposersPath(`proposers/1,eth,8453:${ORIGINAL.toLowerCase()}/+${bot.toLowerCase()}/-${bot}`)
  expect(read.targets).toEqual(targets.slice(0, 2))
  expect(read.changes).toEqual({ add: [{ delegate: bot, label: '' }], remove: [] })
  // What can't be read is said.
  expect(parseProposersPath(`proposers/nochain:${ORIGINAL}/eth:0x12/+0x12`).errors).toEqual(['Unknown chain "nochain"', 'Expected "chain,chain:0xSafe", not "eth:0x12"', 'Expected "chain,chain:0xSafe", not "+0x12"'])
  expect(parseProposersPath('proposers/').errors).toEqual(['No Safes in this link'])
})

test('prevOwner follows the owner list as it changes', () => {
  const [a, b, c, d, e] = ['0xa', '0xb', '0xc', '0xd', '0xe'].map(x => getAddress(x.padEnd(42, '1')))
  const state = { version: '1.3.0', owners: [a, b, c], threshold: 2, nonce: 0 }
  // swap the first owner, then the one right after it: the second swap's prevOwner is the *new* first owner
  const r = buildCalls(parseActions(`swap ${a} ${d}\nswap ${b} ${e}\nremove ${c}\nthreshold 1`).actions, a, state, {})
  expect(r.owners).toEqual([d, e])
  expect(r.threshold).toBe(1)
  const steps = describe({ safe: a, to: a, value: '0', data: packMultiSend(r.calls), operation: 1 } as any)
  expect(r.calls.length).toBe(4)
  expect(steps.map(s => s.op)).toEqual([1]) // `to` is not a known MultiSend, so it is shown as one opaque DELEGATECALL
  const unpacked = unpackMultiSend(packMultiSend(r.calls))
  expect(unpacked.map(u => u.data.slice(0, 10))).toEqual(['0xe318b52b', '0xe318b52b', '0xf8dc5dd9', '0x694e80c3'])
  expect(unpacked[1].data).toContain(d.slice(2).toLowerCase()) // prevOwner of b is now d
  // removing with threshold 2 of 2 remaining lowers the threshold so the call cannot revert
  expect(buildCalls(parseActions(`remove ${c}`).actions, a, { ...state, threshold: 3 }, {}).threshold).toBe(2)
})

test('already-applied changes are skipped, impossible ones fail', () => {
  const [a, b, d] = ['0xa', '0xb', '0xd'].map(x => getAddress(x.padEnd(42, '1')))
  const state = { version: '1.3.0', owners: [d, b], threshold: 1, nonce: 0 }
  const r = buildCalls(parseActions(`swap ${a} ${d}`).actions, a, state, {})
  expect(r.calls.length).toBe(0)
  expect(r.notes[0]).toContain('already done')
  expect(() => buildCalls(parseActions(`swap ${a} 0x${'2'.repeat(40)}`).actions, a, state, {})).toThrow('not an owner')
  expect(() => buildCalls(parseActions('threshold 3').actions, a, state, {})).toThrow('invalid')
})

test('targets: pairs, Safe{Wallet} links and one address on many chains', () => {
  const s = '0x6d447e544D01a59cb0774763bf15526574CffFeD'
  const r = parseTargets(`${s} eth arb1, 10 base   # comment\nhttps://app.safe.global/home?safe=gno:${s}\neth:${s}\nnope:${s}`)
  expect(r.targets.map(t => t.chainId)).toEqual([1, 42161, 10, 8453, 100])
  expect(r.errors.length).toBe(1)
})

test('calls: signatures with args, value, self and raw calldata with {self}', () => {
  const safe = '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address
  const { actions, errors } = parseActions(`0x${'1'.repeat(40)} value=1.5ether transfer(address,uint256) self 1000\nself 0xabcd{self}\n0x${'2'.repeat(40)} setOwners(address[]) [self,0x${'3'.repeat(40)}]`)
  expect(errors).toEqual([])
  const { calls } = buildCalls(actions, safe, { version: '1.3.0', owners: [], threshold: 1, nonce: 0 }, {})
  expect(calls[0].value).toBe(1500000000000000000n)
  expect(calls[0].data).toContain(safe.slice(2).toLowerCase())
  expect(calls[1]).toEqual({ to: safe, value: 0n, data: `0xabcd${safe.slice(2).toLowerCase()}` })
  expect(calls[2].data).toContain('3'.repeat(40))
  expect(parseActions('0xnope transfer(address) x').errors.length).toBe(1)
})

test('importing a source Safe tx rebuilds owner changes per Safe and refuses what it cannot carry', () => {
  const lines = linesFromTx({ safe: ORIGINAL, to: EXAMPLE.to, value: '0', data: DATA, operation: 1 })
  expect(lines).toBe('swap 0x99BC02c239025E431D5741cC1DbA8CE77fc51CE3 0xBd0a74e51729a4D0B92742e67183C4cBc97bCA92\nswap 0xe9A65fe8190fA5A4b5E277b84f0aAce686FDc174 0x4046B37Ffc36B0C723d7Fc64e0C763B698D81934')
  // Same owners in another order: prevOwner is rebuilt for this Safe instead of copied from the source.
  const reordered = [...OWNERS.slice(4), ...OWNERS.slice(0, 4)]
  const { calls } = buildCalls(parseActions(lines).actions, ORIGINAL, { version: '1.3.0', owners: reordered, threshold: 5, nonce: 0 }, {})
  // 0x99BC… is first in this Safe, so its prevOwner is the sentinel 0x…01 (it was 0xDAa0… in the source)
  expect(unpackMultiSend(packMultiSend(calls))[0].data.startsWith(`0xe318b52b${'1'.padStart(64, '0')}`)).toBe(true)
  // The same import on the original owner order reproduces the source exactly.
  expect(packMultiSend(buildCalls(parseActions(lines).actions, ORIGINAL, { version: '1.3.0', owners: OWNERS, threshold: 5, nonce: 13 }, {}).calls)).toBe(DATA)
  // Other calls keep their target, with the source Safe's own address as self.
  expect(linesFromTx({ safe: ORIGINAL, to: '0x1111111111111111111111111111111111111111', value: '5', data: `0xabcdef00${ORIGINAL.slice(2)}`, operation: 0 }))
    .toBe('0x1111111111111111111111111111111111111111 value=5 0xabcdef00{self}')
  // A DELEGATECALL inside a MultiSend would silently become a CALL: refuse it.
  const inner = packMultiSend([{ to: ORIGINAL, value: 0n, data: '0x12345678' }]).replace(/(0000000000000000000000000000000000000000000000000000000000000020[0-9a-f]{64})00/, '$101') as Hex
  expect(() => linesFromTx({ safe: ORIGINAL, to: '0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526', value: '0', data: inner, operation: 1 })).toThrow('DELEGATECALL')
})

test('batch link round-trips and stores identical payloads once', async () => {
  const other = { ...EXAMPLE, safe: '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address, nonce: 0 }
  other.data = DATA.replaceAll(ORIGINAL.slice(2).toLowerCase(), other.safe.slice(2).toLowerCase()) as Hex
  const txs = [EXAMPLE, ...[10, 56, 100, 137, 8453, 42161].map(chainId => ({ ...other, chainId }))]
  const batch = { title: 'Rotate', created: 1, txs, labels: { [NAMES['winthorpe.eth'].toLowerCase()]: 'winthorpe.eth' }, src: { targets: 't', actions: 'a' } }
  const s = await encodeBatch(batch)
  expect(s.length).toBeLessThan(420) // seven transactions of 370 bytes of calldata each
  const back = await decodeBatch(s)
  expect(back).toEqual(batch)
  expect(batchId(back)).toBe(batchId(batch))
  expect(new Set(txs.map(payloadKey)).size).toBe(1)
  // One more Safe is one more address and its chain and nonce, not the calls again.
  expect((await encodeBatch({ ...batch, txs: [...txs, { ...other, chainId: 250 }] })).length - s.length).toBeLessThan(12)
  await expect(decodeBatch(s.slice(0, -10))).rejects.toThrow()
})

test("a link holds calldata without its zero padding and a MultiSend as its calls: every transaction comes back byte for byte", async () => {
  const MULTISEND = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D' as Address, named = (name: string) => getAddress(keccak256(toHex(name)).slice(0, 42))
  const FACTORY = named('factory'), pool = (i: number) => named(`pool ${i}`)
  const ramp = (i: number) => encodeFunctionData({ abi: parseAbi(['function ramp_A_gamma(address _pool, uint256 _future_A, uint256 _future_gamma, uint32 _future_time)']), args: [pool(i), 2_000_000n + BigInt(i), 2_000_000_000_000_000n, 1_797_085_127] })
  // 40 calls on one contract, each naming another pool: what a governance batch is.
  const calls = Array.from({ length: 40 }, (_, i) => ({ to: FACTORY, value: 0n, data: ramp(i) }))
  const big: Tx = { chainId: 1, safe: ORIGINAL, nonce: 7, to: MULTISEND, value: '0', data: packMultiSend(calls), operation: 1 }
  const own = ORIGINAL.slice(2).toLowerCase()
  const odd: Tx[] = [
    { ...big, nonce: 8, to: pool(1), data: '0x', operation: 0 }, // nothing but a target
    { ...big, nonce: 9, to: ORIGINAL, value: (2n ** 256n - 1n).toString(), data: '0x12', operation: 0 }, // the largest value, on the Safe itself, with less than a selector
    { ...big, nonce: 10, to: pool(2), value: '1', data: `0x12345678${'00'.repeat(31)}ff${'ab'.repeat(7)}`, operation: 1 }, // a DELEGATECALL; a word, then a tail that isn't one
    // The Safe's own address twice, a full word, an empty one, one filled from the left (a bytes4), one with a zero in the middle.
    { ...big, nonce: 11, to: pool(3), data: concat(['0xa9059cbb', pad(ORIGINAL), `0x${'ff'.repeat(32)}`, pad('0x'), pad('0xdeadbeef', { dir: 'right' }), pad('0x0100ff'), pad(ORIGINAL)]).toLowerCase() as Hex, operation: 0 },
    { ...big, nonce: 12, data: `${packMultiSend(calls.slice(0, 2))}00` as Hex }, // a byte more than a MultiSend: kept as the bytes it is
    { ...big, nonce: 13, data: packMultiSend([{ to: ORIGINAL, value: 5n, data: '0x' }, { to: pool(4), value: 0n, data: `0x23b872dd${own.padStart(64, '0')}` as Hex }]) }, // calls with a value, with no data, on the Safe, naming the Safe
    // A DELEGATECALL inside a MultiSend stays one.
    { ...big, nonce: 14, data: packMultiSend([{ to: pool(5), value: 0n, data: '0x12345678' }]).replace(/(0000000000000000000000000000000000000000000000000000000000000020[0-9a-f]{64})00/, '$101') as Hex },
  ]
  const batch: Batch = { title: 'Ramp 40 pools — ✓', created: 1_797_000_000_000, txs: [big, ...odd], labels: { [pool(1).toLowerCase()]: 'tricrypto.eth' }, src: { mode: 'replicate' }, signing: 'link' }
  const back = await decodeBatch(await encodeBatch(batch))
  expect(back).toEqual(batch)
  expect(back.txs.map(safeTxHash)).toEqual(batch.txs.map(safeTxHash))
  expect(unpackMultiSend(back.txs[7].data)[0].operation).toBe(1)
  // The same calls on another Safe, with its own address where the first Safe's was: no second copy.
  const there = '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address
  const moved = odd.map(tx => ({ ...tx, chainId: 10, safe: there, to: tx.to === ORIGINAL ? there : tx.to, data: tx.data.replaceAll(own, there.slice(2).toLowerCase()) as Hex }))
  const two = { ...batch, txs: [...batch.txs, ...moved] }
  expect(await decodeBatch(await encodeBatch(two))).toEqual(two)
  expect((await encodeBatch(two)).length - (await encodeBatch(batch)).length).toBeLessThan(odd.length * 8 + 40)
  // 40 calls that each name a different address and amount: 27 characters for the address, which nothing shortens, and
  // a few for the rest. Not the 434 characters of padded hex each call is.
  const alone = (await encodeBatch({ ...batch, txs: [big] })).length
  expect(alone).toBeLessThan(40 * 45)
  expect(alone).toBeLessThan(big.data.length / 8)
})

test('a transaction written as Transaction Builder JSON reads back as the action lines it was', () => {
  // A link doesn't carry the file its batch was made from: Edit rebuilds it from the first Safe's transaction.
  const file = JSON.parse(txBuilderFrom(EXAMPLE, 'Rotate'))
  expect(file).toMatchObject({ version: '1.0', chainId: '1', meta: { name: 'Rotate', createdFromSafeAddress: ORIGINAL } })
  expect(file.transactions).toHaveLength(2)
  expect(linesFromTxBuilder(file)).toBe(linesFromTx(EXAMPLE))
  const single: Tx = { chainId: 10, safe: ORIGINAL, nonce: 1, to: OWNERS[0] as Address, value: '5', data: concat(['0xa9059cbb', pad(ORIGINAL), pad('0x01')]), operation: 0 }
  expect(linesFromTxBuilder(JSON.parse(txBuilderFrom(single)))).toBe(linesFromTx(single))
  expect(linesFromTxBuilder(JSON.parse(txBuilderFrom(single)))).toContain('{self}')
  // When the address isn't "this Safe" on the batch's other Safes, it stays as written.
  expect(linesFromTxBuilder(JSON.parse(txBuilderFrom(single, '', false)))).toBe(`${OWNERS[0]} value=5 ${single.data}`)
  expect(() => txBuilderFrom({ ...single, operation: 1 })).toThrow('DELEGATECALL')
  // Safe{Wallet}'s own files carry each call twice, as data and as contractMethod with its values: they must agree.
  const transfer = { name: 'transfer', inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }], payable: false }
  const call = (amount: string) => ({ transactions: [{ to: OWNERS[0], value: '5', data: single.data, contractMethod: transfer, contractInputsValues: { to: ORIGINAL, amount } }] })
  expect(linesFromTxBuilder(call('1'))).toBe(`${OWNERS[0]} value=5 ${single.data}`)
  expect(() => linesFromTxBuilder(call('2'))).toThrow("Call 1's data isn't transfer with its contractInputsValues")
  // A method with no values given, or none it can encode, leaves the data to speak for itself.
  expect(linesFromTxBuilder({ transactions: [{ ...call('1').transactions[0], contractInputsValues: null }] })).toBe(`${OWNERS[0]} value=5 ${single.data}`)
})

test('signatures are packed in ascending owner order, threshold only', () => {
  const sigs = ['0x3', '0x1', '0x2'].map(o => ({ owner: getAddress(o.padEnd(42, '0')), sig: `0x${o.slice(2).repeat(130)}` as Hex }))
  expect(packSigs(sigs, 2)).toBe(`0x${'1'.repeat(130)}${'2'.repeat(130)}`)
})

test('sync fixes drift per Safe and leaves Safes already in sync alone', () => {
  const [a, b, c, d, e, x] = ['0xa', '0xb', '0xc', '0xd', '0xe', '0xf'].map(v => getAddress(v.padEnd(42, '1')))
  const sync = { kind: 'sync' as const, owners: [a, b, e], threshold: 2, replace: [[c, e]] as [string, string][] }
  // Already at the target: nothing to do.
  expect(buildCalls([sync], a, { version: '1.3.0', owners: [e, a, b], threshold: 2, nonce: 0 }, {}).calls).toHaveLength(0)
  // The usual case: one replacement.
  const usual = buildCalls([sync], a, { version: '1.3.0', owners: [a, b, c], threshold: 2, nonce: 0 }, {})
  expect(usual.calls.map(k => k.data.slice(0, 10))).toEqual(['0xe318b52b'])
  expect(usual.owners).toEqual([a, b, e])
  // Drifted: an extra owner x and a missing owner b. x pairs with e? No: c→e as asked, x→b, d removed.
  const drift = buildCalls([sync], a, { version: '1.3.0', owners: [a, c, x, d], threshold: 3, nonce: 0 }, {})
  expect(new Set(drift.owners)).toEqual(new Set([a, b, e]))
  expect(drift.threshold).toBe(2)
  expect(drift.calls.map(k => k.data.slice(0, 10))).toEqual(['0xe318b52b', '0xe318b52b', '0xf8dc5dd9', '0x694e80c3'].slice(0, drift.calls.length))
  expect(() => buildCalls([{ ...sync, owners: [a, a] }], a, { version: '1.3.0', owners: [a], threshold: 1, nonce: 0 }, {})).toThrow('duplicate')
  expect(() => buildCalls([{ ...sync, threshold: 4 }], a, { version: '1.3.0', owners: [a, b, c], threshold: 2, nonce: 0 }, {})).toThrow('invalid')
})

test('a Transaction Builder JSON goes through the same owner-change conversion as a queued transaction', () => {
  const json = {
    meta: { createdFromSafeAddress: ORIGINAL },
    transactions: [
      { to: ORIGINAL, value: '0', data: null, contractMethod: { name: 'swapOwner', inputs: [{ name: 'prevOwner', type: 'address' }, { name: 'oldOwner', type: 'address' }, { name: 'newOwner', type: 'address' }] },
        contractInputsValues: { prevOwner: OWNERS[3], oldOwner: OWNERS[4], newOwner: NAMES['winthorpe.eth'] } },
      { to: '0x1111111111111111111111111111111111111111', value: '0', data: `0xabcdef00${ORIGINAL.slice(2)}` },
    ],
  }
  const lines = linesFromTxBuilder(json)
  expect(lines.split('\n')).toEqual([`swap ${OWNERS[4]} ${NAMES['winthorpe.eth']}`, '0x1111111111111111111111111111111111111111 0xabcdef00{self}'])
  expect(parseActions(JSON.stringify(json)).actions[0]).toEqual({ kind: 'swap', old: OWNERS[4], new: NAMES['winthorpe.eth'] })
})

test('a stored target stays put after partial execution: no duplicates, no double counting', () => {
  const [a, b, c, d] = ['0xa', '0xb', '0xc', '0xd'].map(v => getAddress(v.padEnd(42, '1')))
  // The proposer's 2-of-2 → 2-of-4 target, saved once.
  const sync = { kind: 'sync' as const, owners: [a, b, c, d], threshold: 2, replace: [] as [string, string][] }
  const notYet = buildCalls([sync], a, { version: '1.3.0', owners: [a, b], threshold: 2, nonce: 0 }, {})
  expect(notYet.calls.map(k => k.data.slice(0, 10))).toEqual(['0x0d582f13', '0x0d582f13'])
  // A Safe where it already executed: nothing to do, rather than "add c and d again".
  expect(buildCalls([sync], a, { version: '1.3.0', owners: [d, c, a, b], threshold: 2, nonce: 1 }, {}).calls).toHaveLength(0)
  // Half done by hand: only the missing owner.
  expect(buildCalls([sync], a, { version: '1.3.0', owners: [c, a, b], threshold: 2, nonce: 1 }, {}).owners).toEqual([d, c, a, b])
})

test('owner changes are built in their order: add C, then replace C with D, ends with D', () => {
  const [a, b, c, d] = ['0xa', '0xb', '0xc', '0xd'].map(v => getAddress(v.padEnd(42, '1')))
  const actions = parseActions(`add ${c}\nswap ${c} ${d}`).actions
  const built = buildCalls(actions, ORIGINAL, { version: '1.3.0', owners: [a, b], threshold: 2, nonce: 0 }, {})
  // Exactly these bytes, to the Safe itself: C goes in first, so the swap's prevOwner is the sentinel.
  const own = (data: Hex) => ({ to: ORIGINAL, value: 0n, data })
  expect(built.calls).toEqual([
    own(encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold', args: [c, 2n] })),
    own(encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: ['0x0000000000000000000000000000000000000001', c, d] })),
  ])
  expect([built.owners, built.threshold]).toEqual([[d, a, b], 2]) // what the Safe ends up with
  expect(unpackMultiSend(packMultiSend(built.calls))).toEqual(built.calls.map(x => ({ ...x, operation: 0 })))
})

test('the nonce never replaces a queued transaction unless chosen, and then only the one chosen; the same transaction keeps its nonce', () => {
  const tx: Tx = { chainId: 1, safe: ORIGINAL, nonce: 5, to: ORIGINAL, value: '0', data: '0x', operation: 0 }
  const other = (nonce: number) => ({ nonce, safeTxHash: `0x${String(nonce).padStart(64, 'a')}` as Hex })
  expect(pickNonce(tx, [], 'after')).toEqual({ nonce: 5 })
  expect(pickNonce(tx, [other(5), other(6)], 'after')).toEqual({ nonce: 7 })
  expect(pickNonce(tx, [other(5), other(6)], other(5).safeTxHash)).toEqual({ nonce: 5 })
  // The second of two queued: the first keeps its place ahead of this one.
  expect(pickNonce(tx, [other(5), other(6)], other(6).safeTxHash.toUpperCase().replace('0X', '0x') as Hex)).toEqual({ nonce: 6 })
  // The one chosen is no longer queued (executed, or deleted): nothing else is replaced in its place.
  expect(pickNonce(tx, [other(5), other(6)], other(9).safeTxHash)).toEqual({ nonce: 7 })
  expect(pickNonce(tx, [], other(5).safeTxHash)).toEqual({ nonce: 5 })
  expect(pickNonce(tx, [other(5), other(8)], 'after')).toEqual({ nonce: 9 }) // after the last one, not into a gap
  expect(pickNonce(tx, [other(3)], 'after')).toEqual({ nonce: 5 }) // below the on-chain nonce: already used up
  // Someone already queued this exact transaction at 6: keep it, whatever the choice.
  const mine = { nonce: 6, safeTxHash: safeTxHash({ ...tx, nonce: 6 }).toUpperCase().replace('0X', '0x') as Hex }
  expect(pickNonce(tx, [other(5), mine, other(7)], 'after')).toEqual({ nonce: 6, same: true })
  expect(pickNonce(tx, [other(5), mine], other(5).safeTxHash)).toEqual({ nonce: 6, same: true })
})

test('a chain with no block for hours is an error, not a Safe: its RPC still answers, with an old snapshot', async () => {
  const now = Date.now(), hour = 3_600_000
  expect([staleness(now - 5 * hour, now), staleness(now - 13 * hour, now), staleness(now - 112 * 24 * hour - hour, now)]).toEqual([undefined, 'No block for 13 hours', 'No block for 112 days'])
  expect([isStale('No block for 13 hours'), isStale('HTTP request failed'), isStale(undefined)]).toEqual([true, false, false])
  // An RPC that answers every read of a Safe, with its newest block as old as `age`.
  let age = 0
  const safe = { VERSION: '1.4.1', getOwners: [ORIGINAL], getThreshold: 1n, nonce: 7n } as Record<string, any>
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const { id, method, params } = await req.json()
      const read = () => { const { functionName } = decodeFunctionData({ abi: SAFE_ABI, data: params[0].data }); return encodeFunctionResult({ abi: SAFE_ABI, functionName, result: safe[functionName] } as any) }
      const result = method === 'eth_getCode' ? '0x60' : method === 'eth_getBlockByNumber' ? { number: '0x1', timestamp: toHex(Math.floor((Date.now() - age) / 1000)), transactions: [] } : read()
      return Response.json({ jsonrpc: '2.0', id, result })
    },
  })
  config.rpc[990001] = server.url.toString()
  try {
    expect(await readSafe(990001, ORIGINAL)).toEqual({ version: '1.4.1', owners: [ORIGINAL], threshold: 1, nonce: 7 })
    age = 112 * 24 * hour + hour
    await expect(readSafe(990001, ORIGINAL)).rejects.toThrow('No block for 112 days')
    // Found, with the reason: not left out as if the Safe weren't on that chain.
    expect(await findSafe(ORIGINAL, 8000, [990001])).toEqual([{ chainId: 990001, safe: ORIGINAL, error: 'No block for 112 days' }])
  } finally { delete config.rpc[990001]; server.stop(true) }
})

test('saved settings read in the current format and the older text lines; anything unreadable is dropped', () => {
  const now = { apiKey: 'k', rpc: { 10: 'https://op.example' }, service: { 100: 'https://gno.example' } }
  expect(settingsFrom(now)).toEqual(now)
  expect(settingsFrom({ rpc: '10 https://op.example\narb1 https://arb.example\nnonsense\n5 ftp://x', service: '', apiKey: ' ' }))
    .toEqual({ apiKey: ' ', rpc: { 10: 'https://op.example', 42161: 'https://arb.example' }, service: {} })
  expect(settingsFrom(null)).toEqual({ apiKey: '', rpc: {}, service: {} })
  expect(settingsFrom({ rpc: { x: 'https://a', 1: 'not a url', 56: 42 } })).toEqual({ apiKey: '', rpc: {}, service: {} })
})
