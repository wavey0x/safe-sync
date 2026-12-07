// What a signer is shown a transaction does, read from its exact bytes: every call, the Safe's own owner changes included,
// decoded only through an explainer (its verified ABI, see verified.test.ts) and identically whether it goes to the Safe
// itself or to any other contract; MultiSend's inner calls one by one; anything else undecoded, with its selector and bytes.
import { expect, test } from 'bun:test'
import { concat, encodeFunctionData, encodePacked, parseAbi, size, toFunctionSelector, type AbiFunction, type Address, type Hex } from 'viem'
import { describe, packMultiSend, SAFE_ABI, unpackMultiSend, type Explainer, type Step, type Tx } from '../src/safe'
import { exact, type Origin } from '../src/verified'

const SAFE = '0x6d447e544D01a59cb0774763bf15526574CffFeD' as Address
const VAULT = '0x2889302a794dA87fBF1D6Db415C1492194663D13' as Address
const SINGLETON = '0x41675C099F32341bf84BFc5382aF534df5C7461a' as Address // Safe 1.4.1, what a Safe proxy resolves to
const MULTISEND = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D' as Address // 1.3.0 MultiSendCallOnly
const OLD = '0x99BC02c239025E431D5741cC1DbA8CE77fc51CE3' as Address, NEW = '0xBd0a74e51729a4D0B92742e67183C4cBc97bCA92' as Address
const ABI = parseAbi([
  'function configureReserve(address reserve, uint256 limit)',
  'function transfer(address to, uint256 amount)',
  'function multiSend(bytes transactions)',
])
const fns = (abi: readonly unknown[]) => abi.filter((f: any) => f.type === 'function') as AbiFunction[]
const configure = encodeFunctionData({ abi: ABI, functionName: 'configureReserve', args: [SAFE, 372819n] })
const swap = encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: ['0x0000000000000000000000000000000000000001', OLD, NEW] })
const threshold = encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold', args: [2n] })
const call = (data: Hex, over: Partial<Tx> = {}): Tx => ({ chainId: 1, safe: SAFE, nonce: 0, to: VAULT, value: '0', data, operation: 0, ...over })
const contract = (address: Address, name: string) => ({ chainId: 1, address, name, match: 'exact_match' as const, at: 0 })
const vault: Origin = { called: contract(VAULT, 'Vault') }
const proxy: Origin = { called: contract(SAFE, 'SafeProxy'), impl: { ...contract(SINGLETON, 'Safe'), asOf: 1 } }
/** An explainer that knows these functions, exactly, as a verified ABI would; anything else it can't explain. */
const knows = (list: AbiFunction[], from: Origin = vault): Explainer => (_, data) => {
  const fn = list.find(f => toFunctionSelector(f) === data.slice(0, 10))
  if (!fn) return { state: 'final', why: 'Its verified ABI has no such function' }
  try { return { fn, args: exact(fn, data), from } } catch { return { state: 'final', why: `The bytes aren't exactly what ${fn.name} encodes` } }
}
/** Records what it's asked about. */
const asking = (explain?: Explainer) => {
  const asked: [Address, Hex][] = []
  return { asked, explain: ((to, data) => (asked.push([to, data]), explain ? explain(to, data) : { state: 'idle', why: 'Not looked up on Sourcify yet' })) as Explainer }
}
/** The same bytes to the Safe and to another contract are the same step, apart from the target. */
const sameEitherWay = (data: Hex, explain?: Explainer, value = '0'): Step => {
  const [self] = describe(call(data, { to: SAFE, value }), explain), [other] = describe(call(data, { value }), explain)
  expect(self.target).toBe('self')
  expect<Step>({ ...self, target: VAULT }).toEqual(other)
  return self
}

test('without an explainer nothing is decoded: not an owner change on the Safe, not a well-known token function anywhere', () => {
  const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [SAFE, 5n] })
  for (const data of [swap, threshold, configure, transfer, '0x12345678' as Hex]) {
    const s = sameEitherWay(data)
    expect(s).toEqual({ target: 'self', op: 0, value: 0n, data, fn: `unknown ${data.slice(0, 10)}`, args: [], raw: data, look: { state: 'idle', why: 'Not looked up on Sourcify yet' } })
  }
  // Only a call without calldata says what it is by itself, and it says the same either way.
  expect(sameEitherWay('0x', undefined, '7')).toEqual({ target: 'self', op: 0, value: 7n, data: '0x', fn: 'send native', args: [] })
  expect(sameEitherWay('0x').fn).toBe('(empty call)')
})

test("a call to the Safe itself goes through the explainer like any other: asked about the Safe's address, shown as it answers", () => {
  // The Safe is a proxy: its owner functions decode only by the implementation's verified ABI, and say so.
  const { asked, explain } = asking(knows(fns(SAFE_ABI), proxy))
  const s = sameEitherWay(swap, explain)
  expect(asked).toEqual([[SAFE, swap], [VAULT, swap]])
  expect([s.fn, s.args.map(a => [a.name, a.param.type, a.value]), s.from, s.raw, s.look]).toEqual(['swapOwner', [
    ['prevOwner', 'address', '0x0000000000000000000000000000000000000001'], ['oldOwner', 'address', OLD], ['newOwner', 'address', NEW],
  ], proxy, undefined, undefined])
  expect(sameEitherWay(threshold, explain).args.map(a => a.value)).toEqual([2n])

  // Nothing of its own is put in where the explainer has nothing: a Safe not verified, not looked up yet, being looked up,
  // or failing, shows its owner change undecoded with the explainer's reason, as for any other contract.
  for (const look of [{ state: 'final', why: 'Not verified on Sourcify for this chain' }, { state: 'idle', why: 'Not looked up on Sourcify yet' },
    { state: 'loading', why: 'Looking up' }, { state: 'error', why: 'Sourcify: Unreachable' }] as const)
    expect(sameEitherWay(swap, () => look)).toMatchObject({ fn: 'unknown 0xe318b52b', args: [], raw: swap, look })
  // An unknown function on the Safe: looked up and undecoded, like an unknown function anywhere.
  const unknown = sameEitherWay('0x12345678', knows(fns(SAFE_ABI), proxy))
  expect([unknown.raw, unknown.look]).toEqual(['0x12345678', { state: 'final', why: 'Its verified ABI has no such function' }])
  // Owner calls with bytes that aren't exactly what they encode: one more, one fewer, an address with high bits set.
  for (const data of [concat([swap, '0x00']), swap.slice(0, -2) as Hex, `${swap.slice(0, 10)}${'ff'.repeat(12)}${swap.slice(34)}` as Hex])
    expect(sameEitherWay(data, knows(fns(SAFE_ABI), proxy)).raw).toBe(data)
})

test("another contract's call decodes to its exact values through the explainer, and says where its ABI came from", () => {
  const max = (1n << 256n) - 1n, data = encodeFunctionData({ abi: ABI, functionName: 'configureReserve', args: [VAULT, max] })
  const [s] = describe(call(data), knows(fns(ABI)))
  expect([s.target, s.fn, s.args.map(a => a.value), s.from, s.raw]).toEqual([VAULT, 'configureReserve', [VAULT, max], vault, undefined])
  for (const bad of [concat([configure, '0x00']), configure.slice(0, -2) as Hex, `${configure.slice(0, 10)}${'ff'.repeat(12)}${SAFE.slice(2).toLowerCase()}${configure.slice(74)}` as Hex])
    expect(describe(call(bad), knows(fns(ABI)))[0].raw).toBe(bad)
})

test("MultiSend's inner calls each go through the explainer, the Safe's own as any other; a MultiSend whose bytes don't split exactly stays whole", () => {
  const inner = [
    { to: VAULT, value: 0n, data: configure }, { to: SAFE, value: 0n, data: swap }, { to: SAFE, value: 0n, data: '0x12345678' as Hex },
    { to: VAULT, value: 0n, data: swap }, { to: VAULT, value: 5n, data: '0xdeadbeef' as Hex },
  ]
  const batch = call(packMultiSend(inner), { to: MULTISEND, operation: 1 })
  // One verified ABI per contract, as Sourcify would have them: the Safe's resolved through its proxy.
  const { asked, explain } = asking((to, data) => (to === SAFE ? knows(fns(SAFE_ABI), proxy) : knows(fns(ABI)))(to, data))
  const steps = describe(batch, explain)
  expect(asked).toEqual(inner.map(c => [c.to, c.data]))
  expect(steps.map(s => [s.fn, s.op, s.target, s.value, s.from, s.raw])).toEqual([
    ['configureReserve', 0, VAULT, 0n, vault, undefined], ['swapOwner', 0, 'self', 0n, proxy, undefined], ['unknown 0x12345678', 0, 'self', 0n, undefined, '0x12345678'],
    ['unknown 0xe318b52b', 0, VAULT, 0n, undefined, swap], ['unknown 0xdeadbeef', 0, VAULT, 5n, undefined, '0xdeadbeef'],
  ])
  // An inner call is the same step as that call made alone.
  for (const [i, c] of inner.entries()) expect(steps[i]).toEqual(describe(call(c.data, { to: c.to, value: String(c.value) }), explain)[0])
  // Without an explainer, every inner call with calldata stays undecoded: owner changes too.
  expect(describe(batch).map(s => [s.target, s.raw, s.look?.state])).toEqual(inner.map(c => [c.to === SAFE ? 'self' : c.to, c.data, 'idle']))

  const whole = (packed: Hex) => {
    const data = encodeFunctionData({ abi: ABI, functionName: 'multiSend', args: [packed] })
    expect(() => unpackMultiSend(data)).toThrow()
    expect(describe(call(data, { to: MULTISEND, operation: 1 }), explain)).toEqual([{ target: MULTISEND, op: 1, value: 0n, data, fn: 'unknown 0x8d80ff0a', args: [], raw: data }])
  }
  const one = encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, SAFE, 0n, BigInt(size(swap)), swap])
  whole(one.slice(0, -2) as Hex) // its data cut short
  whole(concat([one, '0x00'])) // a stray byte after the last call
  whole(`0x02${one.slice(4)}` as Hex) // an operation MultiSend doesn't have
  whole(encodePacked(['uint8', 'address', 'uint256', 'uint256'], [0, VAULT, 0n, 1n << 255n])) // a length past the end
  // Extra bytes after the multiSend's own encoding.
  const padded = concat([encodeFunctionData({ abi: ABI, functionName: 'multiSend', args: [one] }), '0x00'])
  expect(describe(call(padded, { to: MULTISEND, operation: 1 }))[0].raw).toBe(padded)
})
