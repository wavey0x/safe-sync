// What a signer is shown a transaction does, read from its exact bytes: the Safe's own functions on itself, decoded
// here; any other contract's call only through an explainer (its verified ABI, see verified.test.ts); MultiSend's inner
// calls one by one; anything else undecoded, with its selector and bytes.
import { expect, test } from 'bun:test'
import { concat, encodeFunctionData, encodePacked, parseAbi, size, type AbiFunction, type Address, type Hex } from 'viem'
import { describe, ownerOps, packMultiSend, SAFE_ABI, unpackMultiSend, type Explainer, type Tx } from '../src/safe'
import { exact } from '../src/verified'

const SAFE = '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address
const VAULT = '0x2889302a794dA87fBF1D6Db415C1492194663D13' as Address
const MULTISEND = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D' as Address // 1.3.0 MultiSendCallOnly
const ABI = parseAbi([
  'function configureReserve(address reserve, uint256 limit)',
  'function transfer(address to, uint256 amount)',
  'function multiSend(bytes transactions)',
])
const configure = encodeFunctionData({ abi: ABI, functionName: 'configureReserve', args: [SAFE, 372819n] })
const call = (data: Hex, over: Partial<Tx> = {}): Tx => ({ chainId: 1, safe: SAFE, nonce: 0, to: VAULT, value: '0', data, operation: 0, ...over })
/** An explainer that knows one function, exactly, as a verified ABI would. */
const knows = (fn: AbiFunction): Explainer => (_, data) => {
  try { return { fn, args: exact(fn, data), from: { called: { chainId: 1, address: VAULT, name: 'Vault', match: 'exact_match', at: 0 } } } } catch { return { state: 'final', why: 'no' } }
}

test("the Safe's own functions on itself decode here; another contract's calls only through what explains them", () => {
  const threshold = encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold', args: [2n] })
  const [own] = describe(call(threshold, { to: SAFE }))
  expect([own.target, own.fn, own.args.map(a => [a.name, a.param.type, a.value])]).toEqual(['self', 'changeThreshold', [['_threshold', 'uint256', 2n]]])
  expect(ownerOps(call(threshold, { to: SAFE }))).toEqual([{ kind: 'threshold', n: 2 }])

  // Without an explainer nothing else is decoded, not even a well-known token function: a selector can't say what a contract does.
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [SAFE, 5n] })
  for (const data of [configure, transfer]) {
    const [s] = describe(call(data))
    expect([s.raw, s.fn, s.look?.state]).toEqual([data, `unknown ${data.slice(0, 10)}`, 'idle'])
  }
  // The Safe's own functions on another address aren't assumed either.
  expect(describe(call(threshold))[0].raw).toBe(threshold)
  // An unknown function on the Safe itself is never looked up: undecoded, with no lookup state.
  const [self] = describe(call('0x12345678', { to: SAFE }), () => { throw new Error('looked up the Safe itself') })
  expect([self.raw, self.look]).toEqual(['0x12345678', undefined])

  // With one, a call decodes to its exact values, and says where its ABI came from.
  const max = (1n << 256n) - 1n
  const fn = ABI[0] as AbiFunction, [s] = describe(call(encodeFunctionData({ abi: ABI, functionName: 'configureReserve', args: [VAULT, max] })), knows(fn))
  expect([s.fn, s.args.map(a => a.value), s.from?.called.name, s.raw]).toEqual(['configureReserve', [VAULT, max], 'Vault', undefined])
  // Bytes that aren't exactly what the function encodes: one more, one fewer, an address with high bits set.
  for (const data of [concat([configure, '0x00']), configure.slice(0, -2) as Hex, `${configure.slice(0, 10)}${'ff'.repeat(12)}${SAFE.slice(2).toLowerCase()}${configure.slice(74)}` as Hex])
    expect(describe(call(data), knows(fn))[0].raw).toBe(data)
})

test("MultiSend's inner calls are decoded one by one; a MultiSend whose bytes don't split exactly stays whole and undecoded", () => {
  const inner = [{ to: VAULT, value: 0n, data: configure }, { to: SAFE, value: 0n, data: encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold', args: [3n] }) }, { to: VAULT, value: 5n, data: '0xdeadbeef' as Hex }]
  const batch = packMultiSend(inner)
  const steps = describe(call(batch, { to: MULTISEND, operation: 1 }), knows(ABI[0] as AbiFunction))
  expect(steps.map(s => [s.fn, s.op, s.target, s.value, s.raw])).toEqual([
    ['configureReserve', 0, VAULT, 0n, undefined], ['changeThreshold', 0, 'self', 0n, undefined], ['unknown 0xdeadbeef', 0, VAULT, 5n, '0xdeadbeef'],
  ])

  const whole = (packed: Hex) => {
    const data = encodeFunctionData({ abi: ABI, functionName: 'multiSend', args: [packed] })
    expect(() => unpackMultiSend(data)).toThrow()
    expect(describe(call(data, { to: MULTISEND, operation: 1 }))).toEqual([{ target: MULTISEND, op: 1, value: 0n, data, fn: 'unknown 0x8d80ff0a', args: [], raw: data }])
  }
  const one = encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, VAULT, 0n, BigInt(size(configure)), configure])
  whole(one.slice(0, -2) as Hex) // its data cut short
  whole(concat([one, '0x00'])) // a stray byte after the last call
  whole(`0x02${one.slice(4)}` as Hex) // an operation MultiSend doesn't have
  whole(encodePacked(['uint8', 'address', 'uint256', 'uint256'], [0, VAULT, 0n, 1n << 255n])) // a length past the end
  // Extra bytes after the multiSend's own encoding.
  const padded = concat([encodeFunctionData({ abi: ABI, functionName: 'multiSend', args: [one] }), '0x00'])
  expect(describe(call(padded, { to: MULTISEND, operation: 1 }))[0].raw).toBe(padded)
})
