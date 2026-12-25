import { expect, test } from 'bun:test'
import { encodeFunctionData, erc20Abi, parseAbi, type Address } from 'viem'
import { buildCalls, linesFromTxBuilder, parseActions, parseDraft, parseDraftPath, parseProposersPath, SAFE_ABI, SENTINEL, signingOf } from '../src/safe'
import { roomUrl } from '../src/rooms'

const guide = await Bun.file(new URL('../docs/agents.md', import.meta.url)).text()
const safe: Address = '0x1111111111111111111111111111111111111111'
const a: Address = '0x2222222222222222222222222222222222222222'
const b: Address = '0x3333333333333333333333333333333333333333'
const other: Address = '0x4444444444444444444444444444444444444444'
const state = { version: '1.4.1', nonce: 0, owners: [a, other], threshold: 2 }
const limit = encodeFunctionData({ abi: parseAbi(['function setLimit(uint256)']), args: [25n] })
const swap = encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: [SENTINEL, a, b] })
const selfTransfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [safe, 10n ** 18n] })
const transfer = { to: a, value: 1000n, data: '0x' } as const
const call = { to: b, value: 0n, data: limit }

test('the published guide is the complete source, served without any runtime conversion', async () => {
  expect(await Bun.file(new URL('../dist/llms.txt', import.meta.url)).text()).toBe(guide)
})

test('every text and link example in the guide produces the stated targets and exact calls', () => {
  const examples = [...guide.matchAll(/^```(\w*)\n([\s\S]*?)\n```$/gm)]
  const fragment = (text: string) => {
    const url = new URL(text)
    expect(url.origin + url.pathname + url.search).toBe('https://safe-sync.wavey.info/')
    expect(url.href).toBe(text)
    return url.hash.slice(1)
  }
  const drafts = [
    { ids: [1], call: { to: b, value: 0n, data: selfTransfer } },
    { ids: [1, 10], call: { to: safe, value: 0n, data: swap }, owners: [b, other] },
    { ids: [8453], call }, { ids: [1], call: transfer },
  ]
  expect(examples).toHaveLength(drafts.length * 2 + 2)
  for (const [i, example] of drafts.entries()) {
    const text = parseDraft(examples[i * 2][2])
    expect(parseDraftPath(fragment(examples[i * 2 + 1][2]))).toEqual(text)
    expect(text.errors).toEqual([])
    expect(text.targets).toEqual(example.ids.map(chainId => ({ chainId, safe })))
    // Keep the method explicit so the examples stay private on older deployments too.
    expect(examples[i * 2][2]).toEndWith('\nsigning link')
    expect(examples[i * 2 + 1][2]).toEndWith('/signing%20link')
    expect(text.signing).toBe('link')
    const result = buildCalls(parseActions(text.lines).actions, safe, state, {})
    expect(result.calls).toEqual([example.call])
    expect(result.owners).toEqual(example.owners ?? state.owners)
    expect(result.threshold).toBe(2)
  }
  const [builder, proposers] = examples.slice(drafts.length * 2)
  const parsed = parseActions(linesFromTxBuilder(JSON.parse(builder[2])))
  expect(parsed.errors).toEqual([])
  expect(buildCalls(parsed.actions, safe, state, {}).calls).toEqual([transfer, call])
  expect(parseProposersPath(fragment(proposers[2]))).toEqual({
    targets: [{ chainId: 1, safe }, { chainId: 8453, safe }],
    changes: { add: [{ delegate: a, label: 'Keeper bot' }], remove: [b] }, errors: [],
  })
})

test('the guide states the real room address, argument syntax and link encoding', () => {
  expect(guide).toContain(`\`${roomUrl('')}…\``)
  const args = '"two words" ["1000000000000000000","2"]'
  expect(guide).toContain(`\`${args}\``)
  const line = `${b} value=1 set(string,uint256[]) ${args}`
  const encodings = new Map([...guide.matchAll(/(?:`(.)`|(spaces)) as `(%\d\w)`/g)].map(m => [m[2] ? ' ' : m[1], m[3]]))
  expect([...encodings.keys()].sort()).toEqual([...' "#%()/'].sort())
  const path = [`1:${safe}`, line, 'signing link'].map(l => l.replace(/[ "#%()/]/g, c => encodings.get(c)!)).join('/')
  const draft = parseDraftPath(`draft/${path}`)
  expect(draft).toEqual(parseDraft(`1:${safe}\n${line}\nsigning link`))
  expect(draft.errors).toEqual([])
  expect(buildCalls(parseActions(draft.lines).actions, safe, state, {}).calls).toEqual([{ to: b, value: 1n,
    data: encodeFunctionData({ abi: parseAbi(['function set(string,uint256[])']), args: ['two words', [10n ** 18n, 2n]] }) }])
})

test('new drafts default to private, while fixed batches preserve their original signing method', () => {
  const text = `1:${safe}\n${a} value=1`
  const path = `draft/1:${safe}/${a}%20value=1`
  const expected = parseDraft(`${text}\nsigning link`)
  expect(expected.signing).toBe('link')
  expect(parseDraft(text)).toEqual(expected)
  expect(parseDraftPath(path)).toEqual(expected)
  for (const method of ['service', 'onchain'] as const) {
    expect(parseDraftPath(`${path}/signing%20${method}`)).toEqual({ ...expected, signing: method })
  }
  expect(signingOf({})).toBe('service')
})

test('drafts bind each Safe to its own chains, preserve order and reuse the action language', () => {
  const lines = [`swap ${a} ${b}`, 'add someone.eth', `remove ${other}`, 'threshold 1', `${b} transfer(address,uint256) self 9007199254740993`, 'self 0xabcd{self}']
  for (const signing of ['link', 'service', 'onchain'] as const) {
    const text = [`eth,10:${safe}`, `base:${other}`, '', ...lines, `signing ${signing}`, ''].join('\r\n')
    expect(parseDraft(text)).toEqual({
      targets: [{ chainId: 1, safe }, { chainId: 10, safe }, { chainId: 8453, safe: other }],
      signing, lines: lines.join('\n'), errors: [],
    })
  }
  const encoded = `draft/eth:${safe}/${b}%20setName(string)%20%22one%2Ftwo%2520three%23four%22`
  const decoded = parseDraftPath(encoded)
  expect(decoded).toEqual(parseDraft(`eth:${safe}\n${b} setName(string) "one/two%20three#four"`))
  const named = buildCalls(parseActions(decoded.lines).actions, safe, state, {})
  expect(named.calls[0].data).toBe(encodeFunctionData({ abi: parseAbi(['function setName(string)']), args: ['one/two%20three#four'] }))
  const done = buildCalls(parseActions(lines[0]).actions, safe, { ...state, owners: [other, b] }, {})
  expect(done.calls).toEqual([])
  expect(done.notes[0]).toContain('already done')
})

test('bad draft lines, even after valid lines, cannot silently shorten the request', () => {
  const valid = `1:${safe}\n${a} value=1000`
  for (const [line, message] of [
    [`1,unknown:${other}`, 'Unknown chain "unknown"'], [`eth:${safe}`, 'Duplicate target'],
    [`10,10:${other}`, 'Duplicate target'], ['1:0x123', '1:0x123'], ['signing local', 'signing local'],
    ['signing link\nsigning onchain', 'Duplicate signing'], ['delete someone', '"delete someone"'],
    ['add 0xabc', '"add 0xabc"'], ['threshold 0', '"threshold 0"'], [`${a} value=`, 'wei'],
    [`${a} value=-1`, 'wei'], [`${a} value=${1n << 256n}`, 'wei'], [`${b} 0x123`, 'hex bytes'],
  ]) expect(parseDraft(`${valid}\n${line}`).errors.join(' ')).toContain(message)
  expect(parseDraft(`1:${safe}\nsigning link`).errors).toHaveLength(1)
  expect(parseDraft('threshold 2').errors).toHaveLength(1)
  for (const end of ['%ZZ', 'add%20foo.eth%0Athreshold%201', 'x'.repeat(65_536)]) {
    expect(parseDraftPath(`draft/eth:${safe}/${end}`).errors[0]).toContain('Invalid draft link')
  }
})
