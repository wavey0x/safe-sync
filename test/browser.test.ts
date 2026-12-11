// The app itself, built from src and driven in headless Chrome, through the same entry points people use: compose a
// batch, open its link, sign or approve, paste links back, execute. Each person has a browser context of their own.
// On the simple sandbox (a 2-of-2 Safe on three local chains, one made 3-of-3); the mock Safe service logs every request,
// and the link and on-chain batches must send none. Needs anvil, and CHROME set to a Chrome or Chromium binary.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createWalletClient, encodeFunctionData, getAddress, http, parseAbi, publicActions, type Address, type Hex } from 'viem'
import { build } from '../scripts/build'
import { batchId, decodeBatch, encodeBatch, execData, normalizeSig, pack, packMultiSend, parseActions, prepareTarget, readSafe, safeTxHash, short, walletTypedData, type Batch, type Tx } from '../src/safe'
import { approveData, encodeSigs, fileText } from '../src/sharing'
import { startChrome, type Page } from './chrome'
import { ACCOUNTS, SIMPLE_CHAIN_IDS, startSandbox, type Sandbox } from './sandbox'

type Account = (typeof ACCOUNTS)[number]
const [A0, A1, , , A4, , EXECUTOR] = ACCOUNTS
const [ONE, TWO, THREE] = SIMPLE_CHAIN_IDS
const enabled = !!Bun.which('anvil') && !!process.env.CHROME && (await Bun.file(process.env.CHROME).exists())

let sb: Sandbox, chrome: Awaited<ReturnType<typeof startChrome>>, server: ReturnType<typeof Bun.serve>, app: string
const wallet = (a: Account, chainId: number) => createWalletClient({ account: a, transport: http(sb.rpc[chainId]) }).extend(publicActions)
const anvil = (chainId: number, method: string, params: unknown[] = []) => wallet(A0, chainId).request({ method: method as any, params: params as any })
const build3 = async (chainIds: number[], actions: string) => (await Promise.all(chainIds.map(chainId => prepareTarget({ chainId, safe: sb.team }, parseActions(actions).actions, {}))))
  .map(p => { if (p.error || !p.tx) throw new Error(p.error ?? p.skip); return p.tx })

beforeAll(async () => {
  if (!enabled) return
  sb = await startSandbox({ simple: true, rps: 1000 })
  // The third chain's Safe becomes 3-of-3, so two signatures don't execute it.
  const [third] = await build3([THREE], `add ${A4.address}\nthreshold 3`)
  const sigs = await Promise.all([A0, A1].map(async o => {
    const p = JSON.parse(walletTypedData(third)); delete p.types.EIP712Domain
    return { owner: o.address, sig: normalizeSig(await o.signTypedData(p)) }
  }))
  const w = wallet(EXECUTOR, THREE)
  await w.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: third.safe, data: execData(third, sigs, 2), chain: null }) })
  // The app as `bun run sandbox` serves it: the page with the sandbox wallet, whose box picks the account.
  const html = await build(), cfg = {
    runId: String(Date.now()), rpcs: sb.rpc, settings: sb.settings, walletOnly: false, fast: true, link: '',
    accounts: ACCOUNTS.map(a => ({ address: a.address, label: a.address })),
    draft: { mode: 'owners', source: '', excluded: [], nonces: {}, ...sb.draft, signing: 'link' },
  }
  const boot = `window.__SANDBOX__=${JSON.stringify(cfg)};\n${await Bun.file(new URL('sandbox-wallet.js', import.meta.url)).text()}`
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(html.replace('<head>', () => `<head><script>${boot}</script>`), { headers: { 'content-type': 'text/html' } }) })
  app = `http://127.0.0.1:${server.port}/`
  chrome = await startChrome(process.env.CHROME!)
}, 120_000)
afterAll(() => { chrome?.stop(); server?.stop(true); sb?.stop() })

/** Picks the sandbox wallet's account and connects it (after a reload, the app may reconnect the wallet by itself). */
async function connect(p: Page, a: Account) {
  await p.js(`const s = document.querySelector('html > div select'); s.value = ${JSON.stringify(a.address)}; s.dispatchEvent(new Event('change'))`)
  await p.until(`document.querySelector('header .account') || ${p.button('Connect wallet')}`, 'Connect wallet')
  if (!(await p.js(`return !!document.querySelector('header .account')`))) await p.click('Connect wallet')
  await p.until(`document.querySelector('header .account')?.textContent.toLowerCase().includes(${JSON.stringify(a.address.slice(0, 6).toLowerCase())})`, `the wallet as ${a.address}`)
}
/** Makes this page's `method` requests (every one, without) to `rpc` fail, as a flaky RPC's would, until undone. */
async function failRpc(p: Page, rpc: string, method?: string) {
  let failing = true
  p.on('Fetch.requestPaused', ({ requestId, request }) => failing && (!method || request.postData?.includes(`"${method}"`))
    ? p.cdp('Fetch.failRequest', { requestId, errorReason: 'Failed' }) : p.cdp('Fetch.continueRequest', { requestId }))
  await p.cdp('Fetch.enable', { patterns: [{ urlPattern: `${rpc}*` }] })
  return async () => { failing = false; await p.cdp('Fetch.disable') }
}
/** Holds this page's requests to `rpc` until `release` is called; `held` counts them. */
async function holdRpc(p: Page, rpc: string) {
  const paused: string[] = []
  let holding = true
  p.on('Fetch.requestPaused', ({ requestId }) => (holding ? paused.push(requestId) : p.cdp('Fetch.continueRequest', { requestId })))
  await p.cdp('Fetch.enable', { patterns: [{ urlPattern: `${rpc}*` }] })
  return { held: () => paused.length, release: async () => { holding = false; await Promise.all(paused.map(requestId => p.cdp('Fetch.continueRequest', { requestId }))); await p.cdp('Fetch.disable') } }
}
const PASTE = 'textarea[aria-label="Paste a link or signature"]'
/** Opens the field that takes signatures someone sent, with its button: it isn't on the page until asked for. */
async function openPaste(p: Page) {
  await p.until(`document.querySelector('${PASTE}') || document.querySelector('button[aria-label="Add signatures"]')`, 'the Add signatures button')
  await p.js(`if (!document.querySelector('${PASTE}')) document.querySelector('button[aria-label="Add signatures"]').click()`)
  await p.until(`document.querySelector('${PASTE}')`, 'the paste field')
}
/** What the paste field holds; nothing, once it has closed. */
const pasted = (p: Page): Promise<string> => p.js(`return document.querySelector('${PASTE}')?.value ?? ''`)
/** Exercise the browser’s paste event, including the no-click submission path. */
async function pasteIntoBatch(p: Page, text: string) {
  await openPaste(p)
  await p.js(`const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', ${JSON.stringify(text)});
    document.querySelector('textarea[aria-label="Paste a link or signature"]').dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles: true, cancelable: true}))`)
}
const here = (p: Page): Promise<string> => p.js('return location.href')
/** A browser that won't store link signatures (a full or locked-down storage); everything else it stores as usual. */
const NO_SIG_STORE = `const set = Storage.prototype.setItem
Storage.prototype.setItem = function (k, v) { if (String(k).startsWith('safesync:link-proof:')) throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v) }`
const refreshRow = (p: Page, chainId: number) => p.js(`document.querySelector('button[aria-label="Read Chain ${chainId} again"]').click()`)

/** Waits until each Safe's row says these, in order: its count ("1/2"), or its status, or Execute. */
const counts = (p: Page, want: string[]) => p.until(`JSON.stringify([...document.querySelectorAll('table.list tbody tr:not(.details) td.grow-cell')]
  .map(td => td.innerText.trim().split('\\n')[0])) === ${JSON.stringify(JSON.stringify(want))}`, `the rows to read ${want.join(', ')}`)

test.skipIf(!enabled)('signatures by link: composed without the service, signed in two browsers, merged in either order, executed by a third', async () => {
  // The proposer chose Private via URL before Review (the draft has it), so preparing asks the service nothing.
  const proposer = await chrome.page()
  await proposer.go(app)
  await proposer.click('Continue with 3 Safes')
  await proposer.until(`document.querySelector('.signing .seg.on')?.textContent.trim() === 'Private via URL'`, 'the approval method on Action')
  await proposer.click('Review 3 Safes')
  await proposer.until(`/3 ready to sign/.test(document.body.innerText) && !document.querySelector('main .spin')`, 'the review')
  // Why nonces need agreeing on without the service is a hover away, not a paragraph.
  expect(await proposer.js(`return document.querySelector('.review-method .info')?.dataset.tip`)).toContain("Each Safe's on-chain nonce is used")
  expect(await proposer.text()).not.toContain('on-chain nonce is used')
  expect(await proposer.js(`return !!document.querySelector('button[aria-label="Save as file"]')`)).toBe(false) // a link this short is only copied
  await proposer.click('Copy signing link')
  const link = await proposer.copied()
  const batch = await decodeBatch(link.split('#')[1])
  expect(batch.signing).toBe('link')

  // Two owners open their own copies of the link in fresh browsers, read how their signature will travel, sign, and copy
  // a signed link. A1's browser won't store them.
  const sign = async (a: Account, noStore = false) => {
    const p = await chrome.page()
    if (noStore) await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: NO_SIG_STORE })
    await p.go(link)
    await p.until(`document.querySelector('.method') && document.querySelector('button[aria-label="Add signatures"]')`, 'how signatures are shared')
    // How they travel is a label by the fingerprint, its explanation a hover away; nothing to paste into until asked.
    expect(await p.js(`return [document.querySelector('.method').textContent.trim(), document.querySelector('.method .info').dataset.tip]`)).toEqual(['Signatures by link', expect.stringContaining('not through the Safe service')])
    expect(await p.js(`return !!document.querySelector('.signature-input') || !!document.querySelector('button[aria-label="Save as file"]')`)).toBe(false)
    expect(await p.text()).not.toContain('Save signed batch')
    // Who has signed heads the Safes, nobody yet; each Safe's count is on its own row, and nowhere else.
    expect(await p.js("return [document.querySelector('section.card:last-of-type .signed-head')?.textContent.includes('nobody yet'), !!document.querySelector('.card.sticky .signed-by')]")).toEqual([true, false])
    // Each Safe's row says the nonce its transaction is signed for, without opening it.
    expect(await p.js(`return [...document.querySelectorAll('table.list tbody tr:not(.details) .nonce')].map(e => e.textContent.trim())`)).toEqual(batch.txs.map(tx => `nonce ${tx.nonce}`))
    await connect(p, a)
    const entries = await p.js('return history.length')
    await p.click('Sign 3')
    await p.until(`/Signed all 3/.test(document.body.innerText)`, 'three signatures')
    // Beside the result: what's known here, and that the page's address holds it, in place of the link opened.
    const text = await p.text()
    expect(await p.js(`return [...document.querySelectorAll('.signers .signer .tap')].map(e => e.dataset.tip.toLowerCase())`)).toEqual([a.address.toLowerCase()])
    if (noStore) expect(text).toContain('Storage unavailable')
    await p.until(`location.href !== ${JSON.stringify(link)}`, 'the signatures in the address bar')
    expect(await p.js('return history.length')).toBe(entries)
    await p.until(`document.querySelector('button[aria-label="Copy link"]:not(:disabled)')`, 'a copyable link')
    await p.js(`document.querySelector('button[aria-label="Copy link"]').click()`)
    const signed = await p.copied()
    expect(signed).toBe(await here(p))
    return { p, signed }
  }
  const a0 = await sign(A0), a1 = await sign(A1, true)
  expect(a0.signed.startsWith(`${link}.`)).toBe(true)
  // Opening the original again, A0's browser has them, apart from the store an ordinary link uploads from, and its
  // address bar holds them again.
  await a0.p.go(link)
  await connect(a0.p, A0)
  await a0.p.until(`/Signed all 3/.test(document.body.innerText) && location.href === ${JSON.stringify(a0.signed)}`, 'the signatures after a reload')
  const keys: string[] = await a0.p.js('return Object.keys(localStorage)')
  expect(keys.filter(k => k.startsWith('safesync:link-proof:'))).toHaveLength(3)
  expect(keys.filter(k => k.startsWith('safesync:sig:'))).toEqual([])

  // Whoever gathers them opens one returned link and pastes the other, in either order, without connecting a wallet.
  const merge = async (open: string, then: string) => {
    const p = await chrome.page()
    await p.go(open)
    await p.until(p.button('Connect wallet'), 'no wallet')
    await counts(p, ['1/2', '1/2', '1/3'])
    // Opening a link shows its count without narrating the initial import.
    expect(await p.js("return document.querySelector('.merge-note')?.textContent ?? ''")).toBe('')
    await pasteIntoBatch(p, `Signed: ${then}`)
    await p.until(`/3 signatures added/.test(document.body.innerText) && !/1\\/2/.test(document.body.innerText)`, 'the pasted signatures')
    // The same link again adds nothing.
    await pasteIntoBatch(p, then)
    await p.until(`/Already included/.test(document.body.innerText)`, 'nothing added twice')
    return p
  }
  await merge(a1.signed, a0.signed)
  // Or just opens them, one after the other: the browser keeps each transaction's signatures, so the second link shows
  // both signers' with nothing pasted, and what has enough can be executed.
  const opener = await chrome.page()
  await opener.go(a0.signed)
  await counts(opener, ['1/2', '1/2', '1/3'])
  await opener.go(a1.signed)
  await counts(opener, ['2/2', '2/2', '2/3'])
  expect(await opener.js("return document.querySelectorAll('.signers .signer').length")).toBe(2)
  const coordinator = await merge(a0.signed, a1.signed)
  await counts(coordinator, ['2/2', '2/2', '2/3'])
  // Another batch's link is turned away.
  const other: Batch = { ...batch, txs: batch.txs.slice(0, 2) }
  await openPaste(coordinator)
  await coordinator.type(PASTE, `${app}#${await encodeBatch(other)}.${a0.signed.slice(a0.signed.lastIndexOf('.') + 1)}`)
  await coordinator.js(`document.querySelector('${PASTE}').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`)
  await coordinator.until(`/That link is for a different batch/.test(document.body.innerText)`, 'the other batch refused')
  // Still without a wallet, the coordinator copies one link with both; a browser that has never seen the batch opens it.
  await coordinator.click('Copy link')
  const merged = await coordinator.copied()
  const executor = await chrome.page()
  await executor.go(merged)
  await executor.until("document.querySelectorAll('.signers .signer').length === 2", 'the merged link\'s signatures')
  await counts(executor, ['2/2', '2/2', '2/3'])

  // Only the two Safes at their threshold execute, by an account that owns neither.
  await connect(executor, EXECUTOR)
  await executor.click('Queue all executions')
  await executor.until(`/Executed 2 of 3/.test(document.body.innerText)`, 'two executions')
  expect((await readSafe(ONE, sb.team)).owners).toHaveLength(4)
  expect((await readSafe(THREE, sb.team)).nonce).toBe(batch.txs[2].nonce)
  expect(sb.service.requests).toEqual([])
}, 180_000)

test.skipIf(!enabled)('approvals on-chain: per-chain counts from each Safe, nothing sent twice, a reload while one confirms, a rejection, a separate executor', async () => {
  const txs = await build3([ONE, TWO], 'threshold 3')
  const frag = await encodeBatch({ title: 'Threshold 3', created: Date.now(), txs, labels: {}, src: null, signing: 'onchain' }), link = `${app}#${frag}`

  // A0 approves on both chains; the second chain holds its block back, so that approval is still on its way.
  const p0 = await chrome.page()
  await p0.go(link)
  await p0.until(`document.querySelector('.method')?.textContent.trim() === 'Approvals on-chain · gas required' && /public and costs gas/.test(document.querySelector('.method .info').dataset.tip)`, 'what an approval costs')
  await connect(p0, A0)
  await anvil(TWO, 'evm_setAutomine', [false])
  await p0.click('Approve 2')
  await p0.until(`/Approved all 2/.test(document.body.innerText) && /confirming/.test(document.body.innerText)`, 'two approvals sent')
  // A reload goes on waiting for it, and offers nothing to approve again.
  await p0.go(link)
  await connect(p0, A0)
  await p0.until(`document.querySelector('.ico.pending') && /confirming/.test(document.body.innerText)`, 'the approval still on its way')
  expect(await p0.js(`return !${p0.button('Approve 1')} && !${p0.button('Approve 2')}`)).toBe(true)
  await counts(p0, ['1/2', '0/2'])
  // In the same page, another link and back: the row shown now follows the approval on its way. When the RPC fails to give
  // its receipt, it stays held (nothing to approve again) and the row says so; a refresh then finds it on the Safe.
  const away: Batch = { title: 'Away', created: Date.now(), txs: txs.slice(0, 1), labels: {}, src: null, signing: 'link' }
  await p0.js(`location.hash = ${JSON.stringify(await encodeBatch(away))}`)
  await p0.until(`document.querySelector('.fingerprint')?.textContent === ${JSON.stringify(batchId(away))}`, 'the other link')
  await p0.js(`location.hash = ${JSON.stringify(frag)}`)
  await p0.until(`document.querySelector('.ico.pending') && /confirming/.test(document.body.innerText)`, 'the approval followed again')
  const restore = await failRpc(p0, sb.rpc[TWO], 'eth_getTransactionReceipt')
  await anvil(TWO, 'evm_mine'); await anvil(TWO, 'evm_setAutomine', [true])
  await p0.until(`/Your approval isn't confirmed/.test(document.body.innerText)`, 'the receipt it couldn\'t get')
  expect(await p0.js(`return !${p0.button('Approve 1')}`)).toBe(true)
  await restore()
  await refreshRow(p0, TWO)
  await p0.until(`!/confirming/.test(document.body.innerText) && !document.querySelector('.ico.pending')`, 'the approval confirmed')
  await counts(p0, ['1/2', '1/2'])

  // A1 approved the first chain elsewhere; here only the second is left. That approval never reaches a block (the wallet
  // dropped it): once the RPC doesn't know it, A1 may approve again, and rejects that in the wallet.
  const w = wallet(A1, ONE)
  await w.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: sb.team, data: approveData(safeTxHash(txs[0])), chain: null }) })
  const p1 = await chrome.page()
  await p1.go(link)
  await connect(p1, A1)
  await counts(p1, ['2/2', '1/2'])
  await p1.until(p1.button('Execute'), 'the ready row\'s Execute')
  await anvil(TWO, 'evm_setAutomine', [false])
  await p1.click('Approve 1')
  await p1.until(`/confirming/.test(document.body.innerText)`, 'the approval sent')
  const sent: Hex = await p1.js(`return JSON.parse(localStorage.getItem('safesync:approving:${safeTxHash(txs[1])}'))[${JSON.stringify(A1.address.toLowerCase())}]`)
  await anvil(TWO, 'anvil_dropTransaction', [sent]); await anvil(TWO, 'evm_setAutomine', [true])
  await refreshRow(p1, TWO)
  await p1.click('It was dropped: approve again')
  await p1.js(`const c = document.querySelector('html > div input[type=checkbox]'); c.checked = true; c.dispatchEvent(new Event('change'))`)
  await p1.click('Approve 1')
  await p1.until(`/rejected in your wallet/.test(document.body.innerText) && document.querySelector('.ico.warn[aria-label="Rejected in your wallet"]')`, 'the rejection on its row')
  await p1.until(p1.button('Approve 1'), 'the row still to approve')

  // An account that owns neither executes the Safe at quorum; the other keeps its nonce.
  const pe = await chrome.page()
  await pe.go(link)
  await connect(pe, EXECUTOR)
  await pe.click('Queue all executions')
  await pe.until(`/Executed 1 of 2/.test(document.body.innerText)`, 'one execution')
  expect((await readSafe(ONE, sb.team)).threshold).toBe(3)
  expect((await readSafe(TWO, sb.team)).nonce).toBe(txs[1].nonce)
  expect(sb.service.requests).toEqual([])
}, 180_000)

test.skipIf(!enabled)('an ordinary link with the same transactions as a link batch finds none of its signatures, and uploads nothing', async () => {
  // The link batch's transactions on the 3-of-3 Safe, still unexecuted, as an ordinary link in A0's browser.
  const tx: Tx = (await build3([THREE], sb.actions))[0]
  const signedHere = await chrome.page()
  const asLink = `${app}#${await encodeBatch({ title: 'T', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })}`
  await signedHere.go(asLink)
  // A link batch is three steps for its signer (connect, sign, share the link), said before a wallet is connected, each
  // with its action beneath it: the card invites a wallet, and Sign waits for one.
  await signedHere.until(`document.querySelector('.card .wallet.in-card button')?.textContent.trim() === 'Connect wallet'`, 'the card inviting a wallet')
  expect(await signedHere.js(`return [...document.querySelectorAll('.card .flow > .flow-step .step-n')].map(e => e.textContent + ' ' + e.classList[1])`)).toEqual(['1 now', '2 todo', '3 todo'])
  expect(await signedHere.js(`return [...document.querySelectorAll('.card .flow-step')].map(e => e.querySelector('.step-label').textContent + ': ' + [...e.querySelectorAll('.flow-act button')].map(b => (b.textContent.trim() || b.getAttribute('aria-label')) + (b.disabled ? ' (off)' : '')).join(', '))`))
    .toEqual(['Connect: Connect wallet', 'Sign: Sign (off)', 'Share the link: Copy link'])
  // The one action needed now has the light running around it: Connect wallet, then Sign, then Copy link. None is filled.
  const lit = `[...document.querySelectorAll('.card.sticky .glint')].map(b => b.textContent.trim() || b.getAttribute('aria-label'))`
  expect(await signedHere.js(`return ${lit}.concat(document.querySelectorAll('.card.sticky .primary').length)`)).toEqual(['Connect wallet', 0])
  expect(await signedHere.js(`return document.querySelector('button[aria-label="Copy link"]').classList.contains('glint') || !!document.querySelector('.signers')`)).toBe(false)
  expect(await signedHere.js(`return document.querySelector('button[aria-label="Copy link"]').dataset.tip`)).toBe('Copy link')
  await connect(signedHere, A0)
  await signedHere.until(signedHere.button('Sign 1'), 'Sign')
  expect(await signedHere.js(`return ${lit}`)).toEqual(['Sign 1'])
  await signedHere.click('Sign 1')
  await signedHere.until(`/Signed all 1/.test(document.body.innerText)`, 'a link signature')
  // Signed, the signature is nowhere but here: sharing the link is the step that stands out, and it is still owed when
  // the link is opened again. Copying the link is what settles it.
  const owed = `document.querySelector('.share-step.now') && document.querySelector('button[aria-label="Copy link"]').classList.contains('glint')`
  await signedHere.until(owed, 'the link still to share')
  expect(await signedHere.js(`return [...document.querySelectorAll('.card .step-n')].map(e => e.textContent + ' ' + e.classList[1])`)).toEqual(['✓ done', '✓ done', '3 now'])
  // The link's button says what it carries, beside the one that copies the signature alone.
  expect(await signedHere.js(`return [...document.querySelectorAll('.signature-copy button')].map(b => b.dataset.tip)`)).toEqual(['Copy link with signature', 'Copy signature only'])
  // Who has signed so far is listed beside the count: here the connected account alone, marked as such.
  expect(await signedHere.js(`return [...document.querySelectorAll('.signers .signer')].map(e => e.className + ' ' + e.querySelector('.tap').dataset.tip)`)).toEqual([`signer me ${A0.address}`])
  await signedHere.go(asLink)
  await connect(signedHere, A0)
  await signedHere.until(owed, 'the link still to share on coming back')
  await signedHere.click('Copy link')
  await signedHere.until(`document.querySelector('.share-step.done') && !document.querySelector('button[aria-label="Copy link"]').classList.contains('glint')`, 'the link shared')
  const signed = await signedHere.copied()
  expect(sb.service.requests).toEqual([])
  const ordinary: Batch = { title: 'T', created: Date.now(), txs: [tx], labels: {}, src: null }, plain = await encodeBatch(ordinary)
  await signedHere.go(`${app}#${plain}`)
  await connect(signedHere, A0)
  await signedHere.until(signedHere.button('Sign 1'), 'a signature still to make')

  // Elsewhere, the signed link opens, and the ordinary link replaces it while its signatures wait for the Safe's read:
  // they land nowhere, not in the ordinary link's rows, its store or the address bar.
  const racer = await chrome.page()
  await racer.go(app)
  const hold = await holdRpc(racer, sb.rpc[THREE])
  await racer.js(`location.hash = ${JSON.stringify(signed.split('#')[1])}`)
  await racer.until(`document.querySelector('.fingerprint')`, 'the signed link')
  for (let i = 0; !hold.held(); i++) { if (i > 100) throw new Error('No read held'); await Bun.sleep(50) }
  await racer.js(`location.hash = ${JSON.stringify(plain)}`)
  await racer.until(`document.querySelector('.fingerprint')?.textContent === ${JSON.stringify(batchId(ordinary))}`, 'the ordinary link')
  await hold.release()
  await counts(racer, ['0/3'])
  await racer.until(`!document.querySelector('.merge-note')`, 'no merge under way') // the merge for the signed link, had it gone on
  expect(await racer.text()).not.toContain('Added')
  expect(await here(racer)).toBe(`${app}#${plain}`)
  expect(await racer.js(`return Object.keys(localStorage).filter(k => k.startsWith('safesync:sig:') && localStorage.getItem(k) !== '{}')`)).toEqual([])
  expect(sb.service.requests.length).toBeGreaterThan(0) // an ordinary link does read the service
  expect(sb.service.requests.filter(r => !/^(GET|OPTIONS) /.test(r))).toEqual([]) // reads and their CORS preflights only
}, 120_000)

/** Closes what a page was doing (a Safe service batch reads the service), and forgets the requests it made. */
async function leave(p: Page) {
  await p.cdp('Page.navigate', { url: 'about:blank' })
  await p.until(`location.href === 'about:blank'`, 'the page left')
  sb.service.requests.length = 0
}
type Answer = { status?: number; body?: unknown } | undefined
/**
 * A fake Sourcify for this page: `answer` gives each request's status and body, or undefined to fail it as offline. An
 * answer may be a promise: the request waits for it, as a slow or throttled Sourcify's would.
 * Returns every request it saw, with its headers.
 */
async function fakeSourcify(p: Page, answer: (chainId: number, address: string, fields: string) => Answer | Promise<Answer>) {
  const asked: { url: URL; headers: Record<string, string>; method: string }[] = []
  p.on('Fetch.requestPaused', async ({ requestId, request }) => {
    const url = new URL(request.url)
    if (url.hostname !== 'sourcify.dev') return p.cdp('Fetch.continueRequest', { requestId })
    asked.push({ url, headers: request.headers, method: request.method })
    const [, , , , chainId, address] = url.pathname.split('/') // /server/v2/contract/{chainId}/{address}
    const a = await answer(Number(chainId), address, url.searchParams.get('fields') ?? '')
    if (!a) return p.cdp('Fetch.failRequest', { requestId, errorReason: 'NameNotResolved' })
    return p.cdp('Fetch.fulfillRequest', { requestId, responseCode: a.status ?? 200, body: Buffer.from(JSON.stringify(a.body ?? {})).toString('base64'),
      responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'access-control-allow-origin', value: '*' }] })
  })
  await p.cdp('Fetch.enable', { patterns: [{ urlPattern: 'https://sourcify.dev/*' }] })
  return asked
}
/** What a Sourcify request asked for: "chainId address fields". */
const askedFor = (a: { url: URL }) => `${a.url.pathname.split('/').slice(4).join(' ')} ${a.url.searchParams.get('fields')}`
/** Sourcify learns a chain, an address and the fields wanted: never anything else the page holds, nor where it is. */
function expectPrivate(asked: { url: URL; headers: Record<string, string>; method: string }[], secrets: string[]) {
  for (const a of asked) {
    expect([a.method, [...a.url.searchParams.keys()], a.url.hash]).toEqual(['GET', ['fields'], ''])
    expect(Object.keys(a.headers).map(h => h.toLowerCase()).filter(h => ['referer', 'cookie', 'authorization'].includes(h))).toEqual([])
    for (const secret of secrets) expect(a.url.href.toLowerCase()).not.toContain(secret.toLowerCase())
  }
}
type Summary = { text: string; undecoded: boolean; alarm: boolean; retry: number; verified: number }
/**
 * The review's summaries, one per group of Safes: its text, whether it's marked as not decoded, anything alarming in it
 * (a red or amber mark), its Retry lookup buttons and its verified calls.
 */
const summaries = (p: Page): Promise<Summary[]> => p.js(`return [...document.querySelectorAll('.change')].map(c => ({
  text: c.innerText.replace(/\\s+/g, ' '), undecoded: !!c.querySelector('.undecoded'), alarm: !!c.querySelector('.bad, .warn, .undecoded'),
  retry: [...c.querySelectorAll('button')].filter(b => b.textContent.trim() === 'Retry lookup').length, verified: c.querySelectorAll('.verified').length }))`)
/**
 * Nothing review-wide about lookups: no banner of calls not decoded (a mark belongs to its summary), no button to load
 * verified details, no Retry lookup outside a summary, no dialog.
 */
async function expectNoReviewWideLookupUi(p: Page) {
  expect(await p.js(`return {
    stray: [...document.querySelectorAll('.undecoded')].filter(e => !e.closest('.change')).length,
    load: !!${p.button('Load verified details')},
    retry: [...document.querySelectorAll('button')].filter(b => b.textContent.trim() === 'Retry lookup' && !b.closest('.change')).length,
    dialog: !!document.querySelector('dialog[open], [role=dialog], [aria-modal=true]'),
  }`)).toEqual({ stray: 0, load: false, retry: 0, dialog: false })
}

test.skipIf(!enabled)('owner calls use the common verified ABI review and group by exact calldata', async () => {
  const safe = sb.team, implementation = A4.address
  const abi = parseAbi(['function swapOwner(address prevOwner, address oldOwner, address newOwner)'])
  const first = encodeFunctionData({ abi, functionName: 'swapOwner', args: [A0.address, A1.address, EXECUTOR.address] })
  const second = encodeFunctionData({ abi, functionName: 'swapOwner', args: [A4.address, A1.address, EXECUTOR.address] })
  const tx = (chainId: number, data: Hex): Tx => ({ chainId, safe, to: safe, data, nonce: 0, operation: 0, value: '0' })
  // Two more Safes call the same external target with identical bytes. Only one address argument is “this Safe”.
  const txs = [tx(ONE, first), tx(ONE, second), tx(TWO, first), { ...tx(ONE, first), safe: A0.address }, { ...tx(ONE, first), safe: A4.address }]
  const batch: Batch = { title: 'Review calldata', created: Date.now(), labels: {}, src: null, signing: 'link', txs }
  const p = await chrome.page()
  const requests = await fakeSourcify(p, (chainId, address, fields) => {
    const base = { chainId: String(chainId), address, match: 'exact_match', runtimeMatch: 'exact_match', creationMatch: 'exact_match' }
    if (chainId === TWO) return { status: 404 }
    if (address === safe && fields === 'proxyResolution') return { body: { ...base, proxyResolution: { isProxy: true, implementations: [{ address: implementation, name: 'Safe' }] } } }
    if (address === safe) return { body: { ...base, abi: [], compilation: { name: 'SafeProxy' } } }
    if (address === implementation) return { body: { ...base, abi, compilation: { name: 'Safe' } } }
    throw new Error('Unexpected Sourcify target ' + address)
  })
  // Nobody connects a wallet or clicks anything: the review looks its contracts up by itself.
  await p.go(`${app}#${await encodeBatch(batch)}`)
  await p.until("document.querySelectorAll('.change .verified').length === 4 && document.querySelector('.change .undecoded')", 'each distinct interpretation and one unknown call')
  expect(await p.js(`return !!${p.button('Connect wallet')}`)).toBe(true)
  await expectNoReviewWideLookupUi(p)
  const marks = await summaries(p), groups = marks.map(s => s.text)
  expect(groups).toHaveLength(5)
  // Only the summary whose call stays unknown is marked, and it says so in place of a function.
  expect(marks.map(s => s.undecoded)).toEqual([false, false, true, false, false])
  expect(marks.map(s => s.verified)).toEqual([1, 1, 0, 1, 1])
  expect(groups[0]).toContain('swapOwner(prevOwner')
  expect(groups[0]).toContain(short(A0.address))
  expect(groups[1]).toContain(short(A4.address))
  for (const group of groups.slice(0, 2)) {
    expect(group).toContain('oldOwner'); expect(group).toContain('newOwner')
    expect(group).toContain('this Safe'); expect(group).not.toContain('Outgoing')
  }
  expect(groups[2]).toContain(`Unknown call selector ${first.slice(0, 10)}`)
  expect(groups[2]).not.toContain('swapOwner')
  expect(groups.join(' ')).not.toContain('Decoding')
  expect(groups[3]).toContain('prevOwner this Safe')
  expect(groups[4]).toContain('prevOwner ' + short(A0.address))
  expect(groups[4]).not.toContain('this Safe')
  // Two contracts on ONE, plus its proxy resolution; one missing contract on TWO. Five Safes, still one request each.
  expect(requests.map(askedFor).sort()).toEqual([`${ONE} ${safe} abi,compilation.name`, `${ONE} ${safe} proxyResolution`, `${ONE} ${implementation} abi,compilation.name`, `${TWO} ${safe} abi,compilation.name`].sort())
  expectPrivate(requests, [first.slice(2, 10), first.slice(10), second.slice(10), safeTxHash(txs[0]).slice(2)])
  await p.js("document.querySelector('button[aria-label^=\"Details for\"]').click()")
  const detail = await p.js("return document.querySelector('tr.details').innerText")
  for (const value of ['swapOwner', 'prevOwner', A0.address, A1.address, EXECUTOR.address, implementation.slice(0, 6), 'View verified source']) expect(detail).toContain(value)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('a slow Sourcify: each call reads Decoding… with no warning until it answers, four contracts at a time, then each call verified or marked unknown', async () => {
  sb.service.requests.length = 0
  const MULTISEND = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D'
  const [VAULT, UNKNOWN, ...MANY] = ['a1', 'a2', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6'].map(b => getAddress(`0x${b.repeat(20)}`))
  const abi = parseAbi(['function configureReserve(address reserve, uint256 limit)'])
  const configure = (at: Address, limit: bigint) => encodeFunctionData({ abi, functionName: 'configureReserve', args: [at, limit] })
  const tx = (chainId: number, to: Address, data: Hex, operation: 0 | 1): Tx => ({ chainId, safe: sb.team, nonce: 0, to, value: '0', data, operation })
  // A call, a delegatecall Sourcify has no record for, and six calls to six contracts: one Safe each.
  const txs = [tx(ONE, VAULT, configure(VAULT, 11n), 0), tx(TWO, UNKNOWN, '0x12345678', 1),
    tx(THREE, MULTISEND, packMultiSend(MANY.map((to, i) => ({ to, value: 0n, data: configure(to, BigInt(i)) }))), 1)]
  const answer = (chainId: number, address: string): Answer => address.toLowerCase() === UNKNOWN.toLowerCase() ? { status: 404 }
    : { body: { chainId: String(chainId), address, match: 'exact_match', runtimeMatch: 'exact_match', abi, compilation: { name: 'Reserve' } } }
  const all = [`${ONE} ${VAULT}`, `${TWO} ${UNKNOWN}`, ...MANY.map(a => `${THREE} ${a}`)].map(w => `${w} abi,compilation.name`).sort()
  // The link carries a signature: neither it nor anything else of the link reaches Sourcify.
  const batch: Batch = { title: 'Slow', created: Date.now(), txs, labels: {}, src: null, signing: 'link' }
  const sig = await A1.sign({ hash: safeTxHash(txs[0]) }), fragment = `${await encodeBatch(batch)}.${encodeSigs(batch, [{ i: 0, owner: A1.address, sig }])}`

  const p = await chrome.page()
  let release!: () => void
  const throttled = new Promise<void>(r => (release = r))
  const asked = await fakeSourcify(p, async (chainId, address) => { await throttled; return answer(chainId, address) })
  await p.go(`${app}#${fragment}`)
  // Held: every call reads as being decoded, neutrally, a delegatecall as one. Nothing is flagged unknown yet, no
  // lookup has failed, and nothing asks to be clicked.
  await p.until(`document.querySelectorAll('.change').length === 3 && [...document.querySelectorAll('.change')].map(c => c.innerText).join(' ').split('Decoding').length - 1 === 8`, 'eight calls decoding')
  for (let i = 0; asked.length < 4; i++) { if (i > 100) throw new Error('No requests held'); await Bun.sleep(50) }
  const pending = await summaries(p)
  expect(pending.map(s => (s.text.match(/Decoding…/g) ?? []).length)).toEqual([1, 0, 6])
  expect(pending.map(s => (s.text.match(/Decoding delegatecall…/g) ?? []).length)).toEqual([0, 1, 0])
  expect(pending.map(s => [s.alarm, s.retry, s.verified])).toEqual([[false, 0, 0], [false, 0, 0], [false, 0, 0]])
  expect(pending.map(s => s.text).join(' ')).not.toMatch(/Unknown|isn't decoded|couldn't/)
  await expectNoReviewWideLookupUi(p)
  expect(await p.js(`return !!${p.button('Connect wallet')}`)).toBe(true)
  // Eight contracts, but Sourcify is asked about four at once: the rest wait their turn.
  expect(asked).toHaveLength(4)

  release()
  await p.until(`document.querySelectorAll('.change .verified').length === 7 && document.querySelector('.change .undecoded') && !/Decoding/.test(document.querySelector('main section').innerText)`, 'every call decoded or unknown')
  const done = await summaries(p)
  expect(done.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 1], [true, 0, 0], [false, 0, 6]])
  // One call: its contract above it. Six calls on six contracts: numbered, each with its contract beneath it.
  const call = (to: Address, limit: number | bigint) => `configureReserve(reserve ${short(to)}, limit ${limit})`
  expect(done[0].text).toContain(`1 call on ${short(VAULT)}`)
  expect(done[0].text).toContain(`${call(VAULT, 11n)}✓`)
  expect(done[1].text).toContain(`1 call on ${short(UNKNOWN)}`)
  expect(done[1].text).toContain('Unknown delegatecall selector 0x12345678, 4 bytes')
  expect(done[2].text).toContain('6 calls')
  for (const [i, to] of MANY.entries()) expect(done[2].text).toContain(`${i + 1} ${call(to, i)}✓ on ${short(to)}`)
  await expectNoReviewWideLookupUi(p)
  // Each contract once, however often the review drew itself while waiting.
  expect(asked.map(askedFor).sort()).toEqual(all)
  expectPrivate(asked, [sb.team.slice(2), sig.slice(2, 42), fragment.slice(0, 40), fragment.slice(-40), safeTxHash(txs[0]).slice(2), configure(VAULT, 11n).slice(10)])

  // The same batch for on-chain approvals, in a fresh browser: looked up by itself too, still without the Safe service.
  const q = await chrome.page(), seen = await fakeSourcify(q, answer)
  await q.go(`${app}#${await encodeBatch({ ...batch, signing: 'onchain' })}`)
  await q.until(`document.querySelectorAll('.change .verified').length === 7 && document.querySelector('.change .undecoded') && !/Decoding/.test(document.querySelector('main section').innerText)`, 'the on-chain batch decoded')
  expect((await summaries(q)).map(s => s.undecoded)).toEqual([false, true, false])
  expect(await q.js(`return !!${q.button('Connect wallet')}`)).toBe(true)
  expect(seen.map(askedFor).sort()).toEqual(all)
  expect(sb.service.requests).toEqual([])
}, 60_000)

test.skipIf(!enabled)("before any wallet: calls decoded by their contracts' verified ABIs, looked up by themselves, anything else marked with its bytes", async () => {
  sb.service.requests.length = 0 // the ordinary link before this one does read the service
  const SAFE = sb.team, [VAULT, PROXY, IMPL, UNVERIFIED, OFFLINE] = ['1a', '2b', '3c', '4d', '5e'].map(b => getAddress(`0x${b.repeat(20)}`))
  const vaultAbi = parseAbi(['function configureReserve(address reserve, uint256 limit)', 'function setRoutes((address target, uint64 weight)[] routes, bytes32 tag)'])
  const implAbi = parseAbi(['function rebalance(uint256[] amounts, address to)'])
  const configure = (limit: bigint) => encodeFunctionData({ abi: vaultAbi, functionName: 'configureReserve', args: [VAULT, limit] })
  const routes = encodeFunctionData({ abi: vaultAbi, functionName: 'setRoutes', args: [[{ target: PROXY, weight: 3n }, { target: SAFE, weight: 2n ** 63n }], `0x${'ab'.repeat(32)}`] })
  const big = 2n ** 200n, rebalance = encodeFunctionData({ abi: implAbi, functionName: 'rebalance', args: [[1n, big], SAFE] })
  const call = (chainId: number, to: Address, data: Hex, operation: 0 | 1 = 0): Tx => ({ chainId, safe: SAFE, nonce: 7, to, value: '0', data, operation })
  // Known chain ids, read nowhere: this browser reaches only this machine, so each row just can't read its chain.
  const txs = [
    call(1, '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', packMultiSend([configure(372819n), configure(372821n), routes].map(data => ({ to: VAULT, value: 0n, data }))), 1),
    call(10, PROXY, rebalance), call(42161, UNVERIFIED, '0x12345678abcd'), call(8453, OFFLINE, configure(5n)),
  ]
  const record = (chainId: number, address: string, extra: object) => ({ chainId: String(chainId), address, match: 'match', creationMatch: 'exact_match', runtimeMatch: 'exact_match', ...extra })
  let offline = true
  const SOURCE = { 'src/ReserveVault.sol': { content: 'contract ReserveVault { /* <b>not markup</b> */ }' }, 'lib/Math.sol': { content: 'library Math {}' } }
  const p = await chrome.page()
  const asked = await fakeSourcify(p, (chainId, address, fields) => {
    const a = address.toLowerCase()
    if (a === OFFLINE.toLowerCase() && offline) return undefined
    if (fields === 'sources') return { body: record(chainId, address, { sources: SOURCE }) }
    if (fields === 'proxyResolution') return { body: record(chainId, address, { proxyResolution: a === PROXY.toLowerCase() ? { isProxy: true, proxyType: 'EIP1967Proxy', implementations: [{ address: IMPL, name: 'ReserveV2' }] } : { isProxy: false, proxyType: null, implementations: [] } }) }
    if (a === UNVERIFIED.toLowerCase()) return { status: 404, body: { match: null, runtimeMatch: null, chainId: String(chainId), address } }
    if (a === PROXY.toLowerCase()) return { body: record(chainId, address, { abi: parseAbi(['function upgradeTo(address)']), compilation: { name: 'ReserveProxy' }, runtimeMatch: 'match' }) }
    return { body: record(chainId, address, { abi: a === IMPL.toLowerCase() ? implAbi : vaultAbi, compilation: { name: a === IMPL.toLowerCase() ? 'ReserveV2' : 'ReserveVault' } }) }
  })
  const link = `${app}#${await encodeBatch({ title: 'Reserves', created: Date.now(), txs, labels: {}, src: null, signing: 'link' })}`
  const main = async () => (await p.js(`return document.querySelector('main section').innerText`)).replace(/\s+/g, ' ') as string
  // A link batch, opened without a wallet: nobody clicks anything, and its calls are looked up by themselves.
  await p.go(link)
  const settled = `document.querySelectorAll('.change').length === 4 && document.querySelectorAll('.change .verified').length === 4 && document.querySelector('.change .undecoded')
    && [...document.querySelectorAll('.change button')].some(b => b.textContent.trim() === 'Retry lookup') && !/Decoding/.test(document.querySelector('main section').innerText)`
  await p.until(settled, 'the verified calls, one unknown and one lookup failed')
  expect(await p.js(`return !!${p.button('Connect wallet')}`)).toBe(true)
  let text = await main()
  // One ABI request per contract however many calls it has: just the chain, the address and the fields, nothing else.
  expect(asked.map(askedFor).sort()).toEqual([`1 ${VAULT} abi,compilation.name`, `10 ${IMPL} abi,compilation.name`, `10 ${PROXY} abi,compilation.name`, `10 ${PROXY} proxyResolution`, `42161 ${UNVERIFIED} abi,compilation.name`, `8453 ${OFFLINE} abi,compilation.name`].sort())
  expectPrivate(asked, [SAFE.slice(2), configure(372819n).slice(10, 40), safeTxHash(txs[0]).slice(2), link.split('#')[1].slice(0, 40)])
  // The exact values by name: the same contract's two calls, an array of tuples, a proxy's call by its one implementation.
  expect(text).toContain('configureReserve(reserve')
  expect(text.replace(/,/g, '')).toContain('limit 372819')
  expect(text.replace(/,/g, '')).toContain('limit 372821')
  expect(text).toMatch(/setRoutes\(routes \[\(target 0x\w+…\w+, weight 3\), \(target this Safe, weight 9223372036854775808\)\], tag 0x/)
  expect(text).toContain(`rebalance(amounts [1, ${big}], to this Safe)`)
  expect(text).toContain(`1 call on ${short(PROXY)}`)
  // A contract Sourcify doesn't have stays unknown, marked on its own summary with its selector, target and bytes. One it
  // couldn't be asked about offers one Retry lookup, on that summary; nothing is said review-wide.
  const UNVERIFIED_AT = 'Unknown call selector 0x12345678, 6 bytes'
  let marks = await summaries(p)
  expect(marks.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 3], [false, 0, 1], [true, 0, 0], [false, 1, 0]])
  expect(marks[2].text).toContain(UNVERIFIED_AT)
  expect(marks[2].text).toContain(`1 call on ${short(UNVERIFIED)}`)
  expect(marks[3].text).toContain(short(OFFLINE))
  expect(marks[3].text).not.toContain('configureReserve(')
  await expectNoReviewWideLookupUi(p)
  expect(await p.js(`return !!${p.button('Try again')}`)).toBe(false)

  // A Safe's details: every value in full, where the ABI came from and how Sourcify matched it, and the source on request.
  // A call not decoded keeps its bytes in full there, and why: here, the lookup that failed.
  const details = async (chain: string) => {
    await p.js(`document.querySelector('button[aria-label="Details for ${chain}"]').click()`)
    await p.until(`document.querySelector('tr.details .kv')`, 'the details')
    return (await p.js(`return [...document.querySelectorAll('tr.details')].map(d => d.innerText).join('\\n')`)).replace(/\s+/g, ' ') as string
  }
  let kv = await details('Base')
  expect(kv).toContain('Sourcify: Unreachable')
  expect(kv).toContain(configure(5n))
  await p.js(`document.querySelector('button[aria-label="Details for Base"]').click()`)

  offline = false
  await p.js(`[...document.querySelectorAll('.change button')].find(b => b.textContent.trim() === 'Retry lookup').click()`)
  await p.until(`document.querySelectorAll('.change .verified').length === 5 && ![...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Retry lookup')`, 'the call decoded on a second try')
  // A check's tooltip says whose verified ABI decoded the call; how Sourcify matched it is in the details only.
  expect(await p.js(`return [...document.querySelectorAll('.change .verified')].map(e => e.dataset.tip).filter(t => !t.startsWith('Decoded with the verified ABI of ') || /match/.test(t))`)).toEqual([])
  marks = await summaries(p)
  expect(marks.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 3], [false, 0, 1], [true, 0, 0], [false, 0, 1]])
  expect(marks[3].text).toContain(`1 call on ${short(OFFLINE)}`)
  expect(marks[3].text).toContain(`configureReserve(reserve ${short(VAULT)}, limit 5)✓`)
  // Asked again once for the contract that failed, nothing else.
  expect(asked.filter(a => askedFor(a) === `8453 ${OFFLINE} abi,compilation.name`)).toHaveLength(2)
  expect(asked).toHaveLength(7)

  kv = await details('OP Mainnet')
  expect(kv).toContain(`rebalance on ${PROXY} amounts uint256[] [1, ${big}] to address this Safe`)
  expect(kv).toContain(`Called proxy ReserveProxy ${short(PROXY)} (match, metadata differs). Decoded with the ABI Sourcify verified for its implementation ReserveV2 ${short(IMPL)} (exact match), as Sourcify resolved it at`)
  kv = await details('Arbitrum One')
  expect(kv).toContain('Not verified on Sourcify for this chain')
  kv = await details('Ethereum Mainnet')
  expect(kv).toContain(`configureReserve on ${VAULT} reserve address ${VAULT}`)
  expect(kv).toContain('Decoded with the ABI Sourcify verified for ReserveVault')
  expect(asked.filter(a => a.url.searchParams.get('fields') === 'sources')).toEqual([])
  await p.js(`[...document.querySelectorAll('tr.details button')].find(b => b.textContent.trim() === 'View verified source').click()`)
  await p.until(`document.querySelector('.source pre')?.textContent.includes('ReserveVault')`, 'the source')
  expect(await p.js(`return [document.querySelector('.source pre').textContent, document.querySelector('.source pre b'), [...document.querySelectorAll('.source option')].map(o => o.textContent)]`))
    .toEqual(['contract ReserveVault { /* <b>not markup</b> */ }', null, ['src/ReserveVault.sol', 'lib/Math.sol']])
  await p.click('Hide source')
  await p.js(`[...document.querySelectorAll('tr.details button')].find(b => b.textContent.trim() === 'View verified source').click()`)
  await p.until(`document.querySelector('.source pre')`, 'the source again')
  expect(asked.filter(a => a.url.searchParams.get('fields') === 'sources')).toHaveLength(1)

  // Opened again here: every verified ABI comes from this browser's cache, not Sourcify. Only what may have changed is
  // asked again, once: which implementation the proxy resolves to, and the contract Sourcify didn't have.
  await p.until(`new Promise(r => { const q = indexedDB.open('safesync-verified'); q.onsuccess = () => { const c = q.result.transaction('abi').objectStore('abi').count(); c.onsuccess = () => r(c.result >= 4) } })`, 'the cache written')
  const before = asked.length
  await p.go(link)
  await p.until(`document.querySelectorAll('.change .verified').length === 5 && document.querySelector('.change .undecoded') && !/Decoding/.test(document.querySelector('main section').innerText)`, 'the cached calls')
  const again = asked.slice(before).map(askedFor)
  expect(again.filter(w => ![`10 ${PROXY} proxyResolution`, `42161 ${UNVERIFIED} abi,compilation.name`].includes(w))).toEqual([])
  expect(new Set(again).size).toBe(again.length)
  marks = await summaries(p)
  expect(marks.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 3], [false, 0, 1], [true, 0, 0], [false, 0, 1]])
  expect(marks[2].text).toContain(UNVERIFIED_AT)
  expect(asked.filter(a => a.url.searchParams.get('fields') === 'sources')).toHaveLength(1) // the source only ever on request
  expect(sb.service.requests).toEqual([])

  // A Safe service batch looks its calls up by itself, once per contract.
  const q = await chrome.page(), seen = await fakeSourcify(q, (chainId, address) => ({ body: record(chainId, address, { abi: vaultAbi, compilation: { name: 'ReserveVault' } }) }))
  const ordinary = (await noop(ONE, VAULT))
  await q.go(`${app}#${await encodeBatch({ title: 'Reserve', created: Date.now(), txs: [{ ...ordinary, data: configure(9n) }], labels: {}, src: null })}`)
  await q.until(`document.querySelector('.change .verified')`, 'the call looked up')
  expect(seen.map(askedFor)).toEqual([`${ONE} ${VAULT} abi,compilation.name`])
  await q.until("document.querySelector('tr.click .refresh:not(:disabled)')", 'the ordinary batch finished reading the Safe service')
  await leave(q) // it reads the Safe service, as an ordinary batch does: the tests after this one count none
}, 90_000)

test.skipIf(!enabled)("composing: Review decodes the draft's calls by itself however it's signed, each contract asked once, the Safe service only when chosen", async () => {
  sb.service.requests.length = 0
  const MULTISEND = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', abi = parseAbi(['function multiSend(bytes transactions) payable'])
  const data = encodeFunctionData({ abi, functionName: 'multiSend', args: ['0x'] })
  const p = await chrome.page()
  const asked = await fakeSourcify(p, (chainId, address) => ({ body: { chainId: String(chainId), address, match: 'match', runtimeMatch: 'match', abi, compilation: { name: 'MultiSendCallOnly' } } }))
  await p.go(app)
  await p.click('Continue with 3 Safes')
  await p.click('Build transaction')
  // The payload's ⓘ says where to make the file, with a guide the pointer can reach before the tooltip goes.
  const over = (sel: string) => p.js(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))`)
  const tipOn = () => p.js(`return document.querySelector('.tip').classList.contains('on')`)
  await over('.payload-label .info')
  expect(await p.js(`const t = document.querySelector('.tip'); return [t.querySelector('a')?.href, /New transaction/.test(t.innerText)]`))
    .toEqual(['https://help.safe.global/en/articles/40841-transaction-builder', true])
  await over('.choice-label')
  expect(await tipOn()).toBe(true) // on its way to the link
  await over('.tip a')
  await p.js('await new Promise(r => setTimeout(r, 600))')
  expect(await tipOn()).toBe(true) // on the link, it stays
  await over('.choice-label')
  await p.until(`!document.querySelector('.tip').classList.contains('on')`, 'the tooltip gone once the pointer leaves it')
  // A tooltip without a link goes at once.
  await over('.signing .seg')
  expect(await tipOn()).toBe(true)
  await over('.choice-label')
  expect(await tipOn()).toBe(false)
  const source = JSON.stringify({ transactions: [{ to: MULTISEND, value: '0', data }] })
  const field = 'textarea[aria-label="Transaction to copy"]'
  expect(await p.js(`return !!(document.querySelector('.signing').compareDocumentPosition(document.querySelector(${JSON.stringify(field)})) & Node.DOCUMENT_POSITION_FOLLOWING)`)).toBe(true)
  await p.type(field, `https://app.safe.global/transactions/tx?safe=eth:${sb.team}&id=multisig_${sb.team}_0x${'ab'.repeat(32)}`)
  await p.until("document.querySelector('.errors')?.innerText.includes('Transaction Builder JSON')", 'an off-service draft asks for JSON')
  expect(sb.service.requests).toEqual([])
  await p.type(field, source)
  await p.until(`/from a Transaction Builder file/.test(document.body.innerText)`, 'the source read')
  await p.click('Review 3 Safes')
  // The draft shares by link (the sandbox's draft): decoded with no click, no wallet, and the Safe service asked nothing.
  const decoded = (mode: string) => p.until(`document.querySelector('.review-method b')?.textContent.trim() === ${JSON.stringify(mode)} && !document.querySelector('.signing .seg') && /3 ready to/.test(document.body.innerText)
    && document.querySelectorAll('.change').length === 1 && document.querySelectorAll('.change .verified').length === 1 && !/Decoding/.test(document.querySelector('main section').innerText)`, `the call decoded, the same on every Safe (${mode})`)
  const changeMethod = async (mode: string) => {
    await p.click('← Back')
    await p.until(`document.querySelector(${JSON.stringify(field)})?.value === ${JSON.stringify(source)}`, 'the same draft on Action')
    await p.click(mode)
    await p.click('Review 3 Safes')
    await decoded(mode)
  }
  await decoded('Private via URL')
  const once = SIMPLE_CHAIN_IDS.map(id => `${id} ${MULTISEND} abi,compilation.name`).sort()
  expect(asked.map(askedFor).sort()).toEqual(once)
  expectPrivate(asked, [sb.team.slice(2), data.slice(10)])
  expect(await p.js(`return !!${p.button('Connect wallet')}`)).toBe(true)
  expect((await summaries(p)).map(s => [s.undecoded, s.retry, s.alarm])).toEqual([[false, 0, false]])
  await expectNoReviewWideLookupUi(p)
  expect(await p.text()).toContain('multiSend(transactions 0x)')
  expect(sb.service.requests).toEqual([])
  // Approvals on-chain: built again, decoded again from what's known, with nothing more asked of Sourcify or the service.
  await changeMethod('Approve on-chain')
  await p.click('Copy signing link')
  const onchain = await decodeBatch((await p.copied()).split('#')[1])
  expect(onchain.signing).toBe('onchain')
  expect(onchain.txs.every(tx => tx.data === data)).toBe(true)
  expect(asked.map(askedFor).sort()).toEqual(once)
  expect(sb.service.requests).toEqual([])
  // The Safe service: that does read the service, and still asks Sourcify nothing more.
  await changeMethod('Safe API')
  expect(sb.service.requests.some(r => r.startsWith('GET '))).toBe(true)
  expect(asked.map(askedFor).sort()).toEqual(once)
  await leave(p)
}, 60_000)

test.skipIf(!enabled)('Manage proposers is Action for the selected Safes, and leaving it keeps them', async () => {
  sb.service.requests.length = 0
  const p = await chrome.page()
  await p.go(app)
  await p.until(p.button('Continue with 3 Safes'), 'the Safes found')
  expect(await p.text()).not.toContain('Manage proposers')
  await p.js("document.querySelector('.pick[aria-pressed=true]').click()")
  await p.click('Continue with 2 Safes')
  await p.click('Approve on-chain')
  await p.js(`const el = document.querySelector('label.check select'); el.value = '1'; el.dispatchEvent(new Event('change'))`)
  const link = 'a[href*="#proposers/"]'
  // Two rows of three: what the batch does, and how its signatures are collected, each choice in line with the one above.
  expect(await p.js(`return [...document.querySelectorAll('.choices .segs')].map(g => [...g.children].map(c => c.textContent.trim() + ' ' + Math.round(c.getBoundingClientRect().left)))`)
    .then(([type, sig]: string[][]) => [type.map(t => t.replace(/ \d+$/, '')), sig.map(t => t.replace(/ \d+$/, '')), type.map(t => t.match(/\d+$/)![0]).join() === sig.map(t => t.match(/\d+$/)![0]).join()]))
    .toEqual([['Manage owners', 'Manage proposers', 'Build transaction'], ['Safe API', 'Private via URL', 'Approve on-chain'], true])
  expect(await p.js(`return document.querySelector(${JSON.stringify(link)}).textContent.trim()`)).toBe('Manage proposers')
  expect(sb.service.requests).toEqual([])
  await p.js(`document.querySelector(${JSON.stringify(link)}).click()`)
  const onProposers = `document.querySelector('.choices .seg.on')?.textContent.trim() === 'Manage proposers' && /No proposers yet/.test(document.body.innerText)`
  await p.until(onProposers, 'the selected Safes’ proposers')
  // It's Action, as the steps say: Safe before it, and no Review, since each change is made from here.
  const steps = `return [...document.querySelectorAll('.stages .stage')].map(b => b.textContent.trim() + (b.getAttribute('aria-current') ? ' now' : b.disabled ? ' off' : ''))`
  expect(await p.js(steps)).toEqual(['1Safe', '2Action now', '3Review off'])
  // The same two rows: proposers live in the Safe API, so it's the only way their signatures are collected.
  expect(await p.js(`return [[...document.querySelectorAll('.signing .seg.on')].map(b => b.textContent.trim()), [...document.querySelectorAll('.signing .seg:disabled')].map(b => b.textContent.trim())]`))
    .toEqual([['Safe API'], ['Private via URL', 'Approve on-chain']])
  const proposerPage = await here(p)
  expect(sb.service.requests.filter(r => r.startsWith('GET ') && r.includes('/delegates/?safe='))).toHaveLength(2)
  // Another type is Action as it was left.
  await p.click('Manage owners')
  await p.until(`document.querySelector('.stage[aria-current=step]')?.textContent.includes('Action') && !document.querySelector('.p-safes')`, 'back to Action')
  expect(await p.js(steps)).toEqual(['1Safe', '2Action now', '3Review'])
  expect(await p.js("return document.querySelector('label.check select').value")).toBe('1')
  expect(await p.js("return document.querySelector('.signing .seg.on').textContent.trim()")).toBe('Approve on-chain')
  expect(await p.js(`return document.querySelector(${JSON.stringify(link)}).href`)).toBe(proposerPage)
  // Back goes to Safe, as it does from Action, with the same Safes picked.
  await p.js(`document.querySelector(${JSON.stringify(link)}).click()`)
  await p.until(onProposers, 'the proposers page again')
  await p.click('← Back')
  await p.until(`document.querySelector('.stage[aria-current=step]')?.textContent.includes('Safe') && ${p.button('Continue with 2 Safes')}`, 'Safe, with its 2 Safes')
  await p.click('Continue with 2 Safes')
  await p.until(`document.querySelector('label.check select')?.value === '1'`, 'the edited action kept')
  // Its link opened on its own, the page is the same; Build transaction there leaves it for a new batch, with that choice on.
  await p.go(proposerPage)
  await p.until(onProposers, 'a directly opened proposer link')
  await p.click('Build transaction')
  await p.until(`!document.querySelector('.p-safes') && !location.hash.includes('proposers')`, 'the proposers page left')
  expect(await p.js(`return location.hash`)).toBe('')
  expect(await p.js(steps)).toEqual(['1Safe', '2Action now', '3Review off'])
  expect(await p.js("return document.querySelector('.choices .seg.on').textContent.trim()")).toBe('Build transaction')
  // Opened where the draft is for other Safes (here, none), the link's Safes become the draft: Safe shows those.
  await p.js("localStorage.removeItem('safesync:draft')")
  await p.go(proposerPage)
  await p.until(onProposers, 'the link opened with no draft')
  await p.js("document.querySelector('.stages .stage').click()")
  await p.until(`document.querySelector('.stage[aria-current=step]')?.textContent.includes('Safe') && ${p.button('Continue with 2 Safes')}`, 'Safe, with the link’s 2 Safes')
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft')).safes.length")).toBeGreaterThan(0)
  await leave(p)
}, 60_000)

test.skipIf(!enabled)('a late source lookup cannot clear the review of a different action', async () => {
  const p = await chrome.page(), hash = '0x' + 'ef'.repeat(32)
  await p.go(app)
  const source = `https://app.safe.global/transactions/tx?safe=eth:${sb.team}&id=multisig_${sb.team}_${hash}`
  await p.js(`const draft = JSON.parse(localStorage.getItem('safesync:draft'))
    localStorage.setItem('safesync:draft', JSON.stringify({ ...draft, mode: 'replicate', signing: 'service', source: ${JSON.stringify(source)} }))`)
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `const originalFetch = window.fetch.bind(window)
    window.fetch = (url, init) => String(url).endsWith('/${hash}/')
      ? new Promise(resolve => { window.finishSource = () => resolve(new Response('', { status: 404 })) })
      : originalFetch(url, init)` })
  await p.go(app)
  await p.until(p.button('Continue with 3 Safes'), 'the Safe picker')
  expect(await p.js('return !!window.finishSource')).toBe(false)
  await p.click('Continue with 3 Safes')
  await p.until('window.finishSource', 'the source lookup in flight')
  await p.click('Manage owners')
  await p.click('Private via URL')
  await p.click('Review 3 Safes')
  await p.until(`/[1-3] ready to sign/.test(document.querySelector('.summary')?.innerText) && !document.querySelector('.summary')?.innerText.includes('checking')`, 'the owner review')
  const summary = await p.js("return document.querySelector('.summary').innerText")
  await p.js('window.finishSource(); await new Promise(resolve => setTimeout(resolve, 0))')
  expect(await p.js("return document.querySelector('.summary')?.innerText")).toBe(summary)
  expect(await p.js("return !!document.querySelector('main .errors')")).toBe(false)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('opening a draft that failed preflight still decodes its calls', async () => {
  const abi = parseAbi(['function approveHash(bytes32 hash)'])
  const data = encodeFunctionData({ abi, functionName: 'approveHash', args: [`0x${'ab'.repeat(32)}`] })
  const p = await chrome.page()
  let offline = true
  const asked = await fakeSourcify(p, (chainId, address) => offline ? undefined
    : { body: { chainId: String(chainId), address, runtimeMatch: 'exact_match', abi } })
  await p.go(app)
  await p.click('Continue with 3 Safes')
  await p.click('Build transaction')
  // The Safe isn't one of its own owners, so this call fails the simulation.
  await p.type('textarea[aria-label="Transaction to copy"]', JSON.stringify({ transactions: [{ to: sb.team, value: '0', data }] }))
  await p.until(`/from a Transaction Builder file/.test(document.body.innerText)`, 'the source read')
  await p.click('Review 3 Safes')
  await p.until(`/3 need attention/.test(document.body.innerText)`, 'all simulations failed')
  await p.js(`document.querySelector('button[aria-label^="Details for"]').click()`)
  await p.until(`document.querySelector('tr.details')?.innerText.includes('Retry lookup')`, 'the expanded call tried its lookup')
  expect(asked).toHaveLength(1)
  offline = false
  await p.click('Retry lookup')
  await p.until(`document.querySelector('tr.details .fn')?.textContent === 'approveHash'`, 'the failed draft decoded')
  expect(asked).toHaveLength(2)
  expect(await p.js(`return !!document.querySelector('main .change')`)).toBe(false)
  await leave(p)
}, 45_000)

/** A transaction that does nothing but take the Safe's nonce: `to` tells two of them apart. */
const noop = async (chainId: number, to: Address = sb.team): Promise<Tx> => ({ chainId, safe: sb.team, nonce: (await readSafe(chainId, sb.team)).nonce, to, value: '0', data: '0x', operation: 0 })
const addLinks = async (p: Page, text: string, says: string) => {
  await pasteIntoBatch(p, text)
  await p.until(`document.querySelector('.merge-note')?.innerText.includes(${JSON.stringify(says)})`, `"${says}"`)
}
/** Copy link copies what the address bar holds. */
async function copyLinkOf(p: Page) {
  await p.until(`document.querySelector('button[aria-label="Copy link"]:not(:disabled)')`, 'a copyable link')
  await p.js(`document.querySelector('button[aria-label="Copy link"]').click()`)
  const copied = await p.copied()
  expect(copied).toBe(await here(p))
  return copied
}

test.skipIf(!enabled)('equal participants: each address bar holds every signature known there, any page merges any link, tabs share theirs, and devices converge on one link', async () => {
  // On the second chain the Safe is 2-of-4 (A0, A1 and the two added); on the third, 3-of-3 (A0, A1, A4).
  const link = `${app}#${await encodeBatch({ title: 'Peers', created: Date.now(), txs: [await noop(TWO), await noop(THREE)], labels: {}, src: null, signing: 'link' })}`
  const sign = async (p: Page, a: Account, n: number) => {
    await connect(p, a)
    const before = await here(p)
    await p.click(`Sign ${n}`)
    await p.until(`/Signed all ${n}/.test(document.body.innerText) && location.href !== ${JSON.stringify(before)}`, 'signed, in the address bar')
  }

  // Alice signs in one tab. Another tab of her browser, on the original link, has them too; there A4 (Carol, at her desk)
  // signs the third chain, and Alice's first tab takes that up.
  const alice = await chrome.page()
  await alice.go(link)
  await sign(alice, A0, 2)
  const aliceLink = await copyLinkOf(alice)
  const tab = await chrome.page(alice.context)
  await tab.go(link)
  await tab.until(`location.href === ${JSON.stringify(aliceLink)}`, "Alice's signatures in her other tab")
  await counts(tab, ['1/2', '1/3'])
  await sign(tab, A4, 1)
  const withCarol = await copyLinkOf(tab)
  await alice.until(`location.href === ${JSON.stringify(withCarol)}`, "the other tab's signature in the first")
  await counts(alice, ['1/2', '2/3'])

  // A slow chain must not delay carrying its proof or signing the healthy chain.
  const slow = await chrome.page()
  const delayed = await holdRpc(slow, sb.rpc[THREE])
  try {
    await slow.go(aliceLink)
    await counts(slow, ['1/2', 'owner check pending'])
    await connect(slow, A1)
    await slow.click('Sign 1')
    await slow.until('location.href !== ' + JSON.stringify(aliceLink), 'the new signature in the address bar', 5000)
    await slow.js(`document.querySelectorAll('button').forEach(b => { if (b.textContent.trim() === 'Pause') b.click() })`)
    const combined = await copyLinkOf(slow)
    await delayed.release()
    await counts(slow, ['2/2', '1/3'])
    await slow.until(slow.button('Execute'), 'the ready row\'s Execute')
    expect(await here(slow)).toBe(combined)
  } finally { await slow.cdp('Fetch.disable') }

  // Bob signs on his own device, from the original, then adds Alice's older link and the newer one: each once.
  const bob = await chrome.page()
  await bob.go(link)
  await sign(bob, A1, 2)
  const bobLink = await copyLinkOf(bob)
  await addLinks(bob, aliceLink, '2 signatures added')
  await addLinks(bob, aliceLink, 'Already included')
  await addLinks(bob, `Here: ${withCarol}`, '1 signature added')
  const all = await copyLinkOf(bob)
  // Alice adds Bob's own link in her stale page: the same signatures, in another order, make the same link; her other tab follows.
  await addLinks(alice, bobLink, '2 signatures added')
  expect(await here(alice)).toBe(all)
  await tab.until(`location.href === ${JSON.stringify(all)}`, 'the other tab with every signature')
  // A link cut short is refused, and nothing held is lost.
  await addLinks(alice, all.slice(0, -30), 'not readable')
  expect(await copyLinkOf(alice)).toBe(all)
  // Reopening Alice's older link, her browser adds what it knows; Back still leaves the page.
  await alice.go(aliceLink)
  await alice.until(`location.href === ${JSON.stringify(all)}`, 'the older link brought up to date')
  await alice.js('history.back()')
  await alice.until(`location.href === 'about:blank'`, 'Back')
  // A browser that has seen none of it opens the link as it is.
  // Until its Safes are read, a link holding signatures could be fully signed or not: no steps yet, and no Sign.
  const clean = await chrome.page()
  const reading = await holdRpc(clean, sb.rpc[THREE])
  await clean.go(all)
  await clean.until(`/Reading 1 of 2 Safes/.test(document.body.innerText)`, 'one Safe still being read')
  expect(await clean.js(`return !!document.querySelector('.flow') || [...document.querySelectorAll('button')].some(b => b.textContent.trim().startsWith('Sign'))`)).toBe(false)
  await reading.release()
  // Every Safe at its threshold: each keeps its count, and the card's steps are Connect and Execute, the link a tool beside them.
  await counts(clean, ['2/2', '3/3'])
  expect(await here(clean)).toBe(all)
  const steps = `[...document.querySelectorAll('.card.sticky .flow-step')].map(s => s.querySelector('.step-n').textContent + ' ' + s.className.split(' ').pop() + ' ' + s.querySelector('.step-label').textContent)`
  const acts = `[...document.querySelectorAll('.card.sticky .flow-act button, .card.sticky .flow-tools button')].map(b => (b.textContent.trim() || b.getAttribute('aria-label')) + (b.disabled ? ' (off)' : '') + (b.classList.contains('glint') ? ' (lit)' : ''))`
  expect(await clean.js(`return ${steps}`)).toEqual(['1 now Connect', '2 todo Execute'])
  expect(await clean.js(`return ${acts}`)).toEqual(['Connect wallet (lit)', 'Execute (off)', 'Copy link', 'Copy signatures'])
  // Connected, by any account: Execute stands for both Safes, each on its own network; each row keeps its own too.
  await connect(clean, EXECUTOR)
  await clean.until(`${clean.button('Execute 2')}`, 'Execute 2')
  expect(await clean.js(`return ${steps}`)).toEqual(['✓ done Connect', '2 now Execute'])
  expect(await clean.js(`return ${acts}.slice(1)`)).toEqual(['Execute 2 (lit)', 'Copy link', 'Copy signatures'])
  await counts(clean, ['2/2', '3/3'])
  expect(await clean.js(`return document.querySelectorAll('table.list button.exec').length`)).toBe(2)
  expect(await clean.text()).not.toContain('Queue all executions')

  // With the third chain unreachable, a device keeps Alice's signature there waiting for its owner check: it stays in the
  // address bar and in what it copies, and counts once the chain reads again, without adding the link again.
  const offline = await chrome.page()
  const back = await failRpc(offline, sb.rpc[THREE])
  await offline.go(aliceLink)
  await counts(offline, ['1/2', 'owner check pending'])
  expect(await copyLinkOf(offline)).toBe(aliceLink)
  const elsewhere = await chrome.page()
  await elsewhere.go(aliceLink)
  await counts(elsewhere, ['1/2', '1/3'])
  await back()
  await refreshRow(offline, THREE)
  await counts(offline, ['1/2', '1/3'])
  expect(await here(offline)).toBe(aliceLink)

  // Executed: one check, nothing left to connect, sign or share, and each row names the transaction that executed it.
  await clean.click('Execute 2')
  await clean.until(`document.querySelector('.card.sticky .executed')?.innerText.trim() === 'Executed all 2'`, 'both executed')
  const finished = `return [document.querySelectorAll('.card.sticky button').length, [...document.querySelectorAll('table.list .tx-link')].map(e => e.dataset.tx)]`
  const [buttons, sent] = await clean.js(finished) as [number, Hex[]]
  expect(buttons).toBe(0)
  expect(sent).toHaveLength(2)
  for (const [i, chainId] of [TWO, THREE].entries())
    expect(await wallet(A0, chainId).getTransactionReceipt({ hash: sent[i] })).toMatchObject({ status: 'success', to: sb.team.toLowerCase() })
  // Opened afresh, with no wallet: the same, read from each Safe's own events.
  const later = await chrome.page()
  await later.go(all)
  await later.until(`document.querySelector('.card.sticky .executed')?.innerText.trim() === 'Executed all 2' && document.querySelectorAll('table.list .tx-link').length === 2`, 'the executions found')
  expect(await later.js(finished)).toEqual([0, sent])
  expect(sb.service.requests).toEqual([])
}, 180_000)

test.skipIf(!enabled)('opening overlapping links updates the address bar and Copy link in both tabs', async () => {
  const tx = await noop(THREE), hash = safeTxHash(tx)
  const batch: Batch = { title: 'Overlapping links', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' }
  const base = `${app}#${await encodeBatch(batch)}.`
  const proofs = await Promise.all([A0, A1, A4].map(async a => ({ i: 0, owner: a.address, sig: await a.sign({ hash }) })))
  const first = base + encodeSigs(batch, proofs.slice(0, 2)), second = base + encodeSigs(batch, proofs.slice(1))
  const all = base + encodeSigs(batch, proofs)
  const p = await chrome.page(), peer = await chrome.page(p.context)
  await p.go(first)
  expect(await copyLinkOf(p)).toBe(first)
  // Try Copy at the first notification of the other tab's new proof. A stale link must never reach the clipboard.
  await p.js(`window.addEventListener('storage', e => {
    if (e.key !== ${JSON.stringify(`safesync:link-proof:${hash}:${A4.address.toLowerCase()}`)}) return
    document.querySelector('button[aria-label="Copy link"]').click()
    window.copyAtNotification = window.__copied ?? null
  })`)
  await peer.go(second)
  await p.until("'copyAtNotification' in window", 'the peer signature notification')
  expect([null, all]).toContain(await p.js('return window.copyAtNotification'))
  for (const tab of [peer, p]) expect(await copyLinkOf(tab)).toBe(all)
  await p.go(second)
  expect(await copyLinkOf(p)).toBe(all)
}, 30_000)

test.skipIf(!enabled)('paste waits for owner reads without blocking a peer link or replacing newer input', async () => {
  const tx = await noop(TWO, A0.address), hash = safeTxHash(tx)
  const batch: Batch = { title: 'Paste', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' }
  const link = `${app}#${await encodeBatch(batch)}`
  const raw = await A0.sign({ hash }), peer = await A1.sign({ hash })
  const peerLink = link + '.' + encodeSigs(batch, [{ i: 0, owner: A1.address, sig: peer }])
  const p = await chrome.page(), hold = await holdRpc(p, sb.rpc[TWO])
  const field = PASTE
  try {
    await p.go(link)
    // The field opens from its button, with the cursor in it, and closes with Escape or the button.
    await openPaste(p)
    expect(await p.js(`return document.activeElement === document.querySelector('${field}') && document.querySelector('button[aria-label="Add signatures"]').getAttribute('aria-expanded')`)).toBe('true')
    await p.js(`document.querySelector('${field}').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await p.until(`!document.querySelector('${field}') && document.querySelector('button[aria-label="Add signatures"]').getAttribute('aria-expanded') === 'false'`, 'the field closed')
    await pasteIntoBatch(p, raw)
    await p.until(`document.querySelector('.merge-note')?.textContent.includes('Checking Safe owners')`, 'waiting for Safe owners')
    // What's taken in closes the field behind it; what isn't stays, to be put right.
    await addLinks(p, peerLink, '1 signature added')
    expect(await p.js("return [...document.querySelectorAll('.merge-note')].map(e => e.className + ': ' + e.textContent)")).toEqual(['merge-note good: ✓ 1 signature added'])
    await p.until(`!document.querySelector('${field}')`, 'the field closed once its link was added')
    await pasteIntoBatch(p, 'bad input')
    await p.until("document.querySelector('.merge-note.bad')", 'invalid paste feedback')
    await hold.release()
    await p.until("document.querySelectorAll('.signers .signer').length === 2", 'the original paste synced automatically')
    expect(await pasted(p)).toBe('bad input')
    expect(await p.js("return !!document.querySelector('.merge-note.bad')")).toBe(true)
    await p.type(field, raw)
    await p.js("document.querySelector('.signature-input [aria-label=\"Add\"]').click()")
    await p.until("document.querySelector('.merge-note')?.textContent === 'Already included'", 'the text submitted with the arrow')
    expect(await pasted(p)).toBe('')
    await openPaste(p)
    await p.js(`const el = document.querySelector('${field}'); el.value = ${JSON.stringify(peerLink)};
      el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: el.value, bubbles: true }))`)
    await p.until(`!document.querySelector('${field}') && document.querySelector('.merge-note')?.textContent === 'Already included'`, 'a phone keyboard clipboard insertion')
    // Another transaction at this Safe's nonce (a replacement) is another batch. Its link is refused, naming the nonce;
    // an owner's bare signature for it, which says nothing of what it signs, is refused as no owner's for this batch.
    // Neither adds anything.
    const replacement: Batch = { ...batch, txs: [await noop(TWO, A1.address)] }
    await pasteIntoBatch(p, `${app}#${await encodeBatch(replacement)}`)
    await p.until(`document.querySelector('.merge-note.bad')?.textContent.includes('different batch') && document.querySelector('.merge-note.bad').textContent.endsWith('another transaction at nonce ${tx.nonce}')`, 'the replacement link refused')
    await pasteIntoBatch(p, await A0.sign({ hash: safeTxHash(replacement.txs[0]) }))
    await p.until(`document.querySelector('.merge-note.bad')?.textContent.includes("not a current owner's signature for this batch. Check which batch it's for")`, 'the replacement signature refused')
    expect(await p.js("return !!document.querySelector('.merge-note.good') || document.querySelectorAll('.signers .signer').length !== 2")).toBe(false)
    await p.js(`document.querySelector('button[aria-label="Add signatures"]').click()`)
    await p.until(`!document.querySelector('${field}')`, 'the field closed')
    // No button to read the Safes again: each row has its own, and coming back to the tab after a while reads them all.
    expect(await p.js(`return [...document.querySelectorAll('.signature-panel button[aria-label]:not(.tap)')].map(b => b.getAttribute('aria-label'))`)).toEqual(['Copy link', 'Copy signatures'])
    // Its one Safe now has both signatures: executing is the step, and its row has no Execute of its own.
    expect(await p.js(`return [[...document.querySelectorAll('.card.sticky .step-label')].map(e => e.textContent), document.querySelectorAll('table.list button.exec').length]`)).toEqual([['Connect', 'Execute'], 0])
    expect(await p.js(`return [...document.querySelectorAll('.signed-head button:not(.tap)')].map(b => b.getAttribute('aria-label'))`)).toEqual(['Add signatures'])
    expect(await p.js(`return [...document.querySelectorAll('.signature-copy button')].map(b => b.dataset.tip)`)).toEqual(['Copy link with signatures', 'Copy signatures only'])
    // Both signers head the Safes, with no wallet connected to mark either as the reader's own.
    expect(await p.js(`return [...document.querySelectorAll('.signers .signer')].map(e => e.className + ' ' + e.querySelector('.tap').dataset.tip.toLowerCase())`)).toEqual([A0.address, A1.address].map(a => `signer ${a.toLowerCase()}`).sort())
    // The manual clipboard fallback stays alongside its own explanation and can be dismissed.
    await p.js("navigator.clipboard.writeText = async () => { throw new Error('Clipboard denied') }")
    await p.click('Copy link')
    await p.until("document.querySelector('textarea[aria-label=\"Text to copy\"]')", 'the manual clipboard fallback')
    expect(await p.js("return document.querySelector('textarea[aria-label=\"Text to copy\"]').value")).toBe(await here(p))
    await p.js("document.querySelector('[aria-label=\"Dismiss manual copy\"]').click()")
    expect(await p.js("return !!document.querySelector('textarea[aria-label=\"Text to copy\"]')")).toBe(false)
  } finally { await p.cdp('Fetch.disable') }
}, 60_000)

/** A file dragged onto the page and dropped, as the browser reports it. */
const dropFile = (p: Page, name: string, text: string, over = false) => p.js(`const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)}, { type: 'text/plain' }))
  for (const type of ${JSON.stringify(over ? ['dragenter', 'dragover'] : ['dragenter', 'dragover', 'drop'])}) window.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }))`)

test.skipIf(!enabled)('a batch too long to paste travels as a file: saved from its icon, opened by dropping it, and its signatures added by dropping it on the same batch', async () => {
  // Calldata no link can shorten: random bytes, sent to an account. Far more than one chat message, or this address bar, holds.
  const data = `0x${Array.from(crypto.getRandomValues(new Uint8Array(60_000)), b => b.toString(16).padStart(2, '0')).join('')}` as Hex
  const batch: Batch = { title: 'Long', created: Date.now(), txs: [{ ...(await noop(TWO, A0.address)), data }], labels: {}, src: { mode: 'replicate' }, signing: 'link' }
  const url = `${app}#${await encodeBatch(batch)}`
  expect(url.length).toBeGreaterThan(65_536)
  const fresh = async (noSignatureStorage = false) => {
    const p = await chrome.page()
    await fakeSourcify(p, () => ({ status: 404 }))
    // What Save as file writes is kept for the test to read, in place of a download.
    await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `URL.createObjectURL = blob => { blob.text().then(t => { window.__saved = t }); return 'about:blank#saved' }
      HTMLAnchorElement.prototype.click = function () { window.__savedAs = this.download }` })
    if (noSignatureStorage) await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: NO_SIG_STORE + `
      for (const key of ['replaceState', 'pushState']) {
        const original = history[key].bind(history)
        history[key] = (...args) => { if (String(args[2]).length > 65536) throw new Error('URL too long'); return original(...args) }
      }` })
    await p.go(app)
    return p
  }
  const opened = (p: Page, count: string) => p.until(`document.querySelector('.fingerprint')?.textContent === ${JSON.stringify(batchId(batch))} && document.querySelector('table.list tbody tr:not(.details) td.grow-cell')?.innerText.trim().split('\\n')[0] === ${JSON.stringify(count)}`, `the batch with ${count} signatures`)
  const saved = async (p: Page): Promise<{ name: string; text: string }> => {
    await p.until('window.__saved && window.__savedAs', 'a saved file')
    return p.js('const f = { name: window.__savedAs, text: window.__saved }; window.__saved = window.__savedAs = undefined; return f')
  }

  // Dropped on the page: the file Safe Sync saves, or the link in any text file. The Safe page has no file picker.
  const signer = await fresh(true)
  expect(await signer.js(`return document.querySelectorAll('input[type=file]').length`)).toBe(0)
  await dropFile(signer, 'by-hand.txt', `Please sign:\n${url}\n`)
  await opened(signer, '0/2')
  expect(await here(signer)).toBe(app) // too long for this address bar: Copy link says so, and still copies it whole
  expect(await signer.js(`return document.querySelector('button[aria-label="Copy link"]').dataset.tip`)).toContain("address bar can't hold")
  await connect(signer, A0)
  await signer.click('Sign 1')
  await signer.until(`/Signed all 1/.test(document.body.innerText)`, 'signed')
  expect(await signer.text()).toContain('Storage unavailable')
  await signer.js(`document.querySelector('button[aria-label="Settings"]').click()`)
  await signer.js(`document.querySelector('button[aria-label="Close settings"]').click()`)
  await opened(signer, '1/2')
  await signer.click('Copy link')
  const full = await signer.copied()
  expect(full.startsWith(`${url}.`)).toBe(true)
  // Too long for a chat message, so a second icon saves it as a file, named by its fingerprint. Its tooltip says why.
  expect(await signer.js(`return document.querySelector('button[aria-label="Save as file"]').dataset.tip`)).toContain('too long for one chat message')
  await signer.click('Save as file')
  const signedFile = await saved(signer)
  expect(signedFile).toEqual({ name: `safe-sync-${batchId(batch)}.txt`, text: fileText(full) })
  await signer.click('Copy signature')
  const raw = await signer.copied()
  expect(raw).toMatch(/^0x[0-9a-f]{130}$/i)

  // Dropped anywhere on an empty page, the saved file opens with its signature. While it's held over the page, the page says so.
  const other = await fresh()
  await dropFile(other, signedFile.name, signedFile.text, true)
  await other.until(`document.querySelector('.drop-over')?.textContent.trim() === 'Drop to open'`, 'the page taking a file')
  await dropFile(other, signedFile.name, signedFile.text)
  await opened(other, '1/2')
  expect(await other.js(`return !!document.querySelector('.drop-over')`)).toBe(false)
  expect((await here(other)).startsWith(`${url}.`)).toBe(true)
  // The unsigned batch open elsewhere takes the file's signature when it's dropped there: the same as pasting its link.
  const stale = await fresh()
  await dropFile(stale, 'unsigned.txt', fileText(url))
  await opened(stale, '0/2')
  await dropFile(stale, signedFile.name, signedFile.text)
  await stale.until(`document.querySelector('.merge-note')?.innerText.includes('1 signature added')`, 'the dropped signature added')
  await counts(stale, ['1/2'])
  await addLinks(stale, raw, 'Already included')
  // A file that isn't a batch says so where the batch is, and leaves it open.
  await dropFile(stale, 'notes.txt', 'nothing to sign here')
  await stale.until(`/No Safe Sync link in that file/.test(document.body.innerText)`, 'why the file did not open')
  await opened(stale, '1/2')
  // Dragged text isn't a file: the page leaves it alone.
  await stale.js(`const dataTransfer = new DataTransfer(); dataTransfer.setData('text/plain', 'x'); window.dispatchEvent(new DragEvent('dragenter', { dataTransfer, bubbles: true, cancelable: true }))`)
  expect(await stale.js(`return !!document.querySelector('.drop-over')`)).toBe(false)
  expect(sb.service.requests).toEqual([])
}, 120_000)

test.skipIf(!enabled)('a link from before the short format is passed on short, as the same batch; Edit rebuilds its draft from its transactions alone', async () => {
  // One call repeated on three Safes, as an earlier version linked it: compressed JSON holding the whole draft, with the
  // Transaction Builder file it came from.
  const data = encodeFunctionData({ abi: parseAbi(['function getThreshold() view returns (uint256)']) }) // on the Safe itself: it changes nothing
  const txs = await Promise.all([ONE, TWO, THREE].map(async chainId => ({ ...(await noop(chainId)), data })))
  const batch: Batch = { title: 'Call getThreshold on 3 Safes', created: Date.now(), txs, labels: {}, src: { mode: 'replicate' }, signing: 'link' }
  const source = JSON.stringify({ version: '1.0', chainId: String(ONE), meta: { name: 'Transfer', description: Array.from(crypto.getRandomValues(new Uint8Array(2000)), b => b.toString(16).padStart(2, '0')).join(''), createdFromSafeAddress: sb.team }, transactions: [{ to: sb.team, value: '0', data }] })
  const draft = { safes: [sb.team], mode: 'replicate', owners: [], threshold: null, startedFrom: '', excluded: [], source, nonces: {}, signing: 'link' }
  const old = `${app}#${await pack(JSON.stringify({ v: 2, m: 'link', title: batch.title, created: batch.created, labels: {}, src: draft,
    p: [['self', '0', data, 0]], t: txs.map(tx => [tx.chainId, tx.safe, tx.nonce, 0]) }))}`
  const now = `${app}#${await encodeBatch(batch)}`
  expect(old.length).toBeGreaterThan(now.length * 4)

  // Opened, the address bar and Copy link hold it in today's format: the same transactions and fingerprint, without the draft.
  const signer = await chrome.page()
  await fakeSourcify(signer, () => ({ status: 404 }))
  await signer.go(old)
  await signer.until(`document.querySelector('.fingerprint')?.textContent === ${JSON.stringify(batchId(batch))} && document.querySelector('button[aria-label="Copy link"]:not(:disabled)')`, 'the batch from the earlier link')
  await signer.click('Copy link')
  const brief = await signer.copied()
  expect(brief).toBe(now)
  expect(await here(signer)).toBe(now)

  // Edit, from the short link in a browser that never had the draft: the same Safes, chains and calls, so the same batch again.
  const editor = await chrome.page()
  await fakeSourcify(editor, () => ({ status: 404 }))
  await editor.go(brief)
  await editor.until(`document.querySelector('.fingerprint')?.textContent === ${JSON.stringify(batchId(batch))}`, 'the batch from the short link')
  await editor.click('Edit')
  await editor.until(`/1 call from a Transaction Builder file/.test(document.body.innerText) && document.querySelector('.signing .seg.on')?.textContent.trim() === 'Private via URL'`, 'the draft rebuilt')
  await editor.click('Review 3 Safes')
  await editor.until(`/3 ready to sign/.test(document.body.innerText) && !document.querySelector('main .spin')`, 'the review again')
  await editor.click('Copy signing link')
  const again = await decodeBatch((await editor.copied()).split('#')[1])
  expect(again.txs).toEqual(batch.txs)
  expect(batchId(again)).toBe(batchId(batch))
  expect(again.src).toEqual({ mode: 'replicate' })
  expect(sb.service.requests).toEqual([])
}, 120_000)

test.skipIf(!enabled)('a long list of calls shows its first five with the rest one click away, and each call as its bytes on request', async () => {
  const VAULT = getAddress(`0x${'c0de'.repeat(10)}`), configure = (limit: bigint) => encodeFunctionData({ abi: parseAbi(['function configureReserve(address reserve, uint256 limit)']), args: [VAULT, limit] })
  const calls = Array.from({ length: 12 }, (_, i) => ({ to: VAULT, value: 0n, data: configure(BigInt(i)) }))
  const tx: Tx = { ...(await noop(ONE)), to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', data: packMultiSend(calls), operation: 1 }
  const p = await chrome.page()
  await fakeSourcify(p, (chainId, address) => ({ body: { chainId: String(chainId), address, match: 'exact_match', runtimeMatch: 'exact_match', abi: parseAbi(['function configureReserve(address reserve, uint256 limit)']), compilation: { name: 'ReserveVault' } } }))
  await p.go(`${app}#${await encodeBatch({ title: 'Reserves', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })}`)
  const rows = `[...document.querySelectorAll('.calls > li')].map(li => li.innerText.replace(/\\s+/g, ' '))`
  await p.until(`document.querySelectorAll('.calls .verified').length === 5`, 'the first five calls, decoded')
  // The contract every call is made on is said once, above them; each line is its number and its call.
  expect(await p.js(`return document.querySelector('.calls-head .grow').innerText.replace(/\\s+/g, ' ')`)).toBe(`12 calls on ${short(VAULT)}`)
  expect(await p.js(`return ${rows}`)).toEqual([0, 1, 2, 3, 4].map(i => `${i + 1} configureReserve(reserve ${short(VAULT)}, limit ${i})✓`))
  const more = `document.querySelector('.more-calls')`
  expect(await p.js(`return [${more}.innerText.trim(), ${more}.getAttribute('aria-expanded'), !!${more}.querySelector('svg')]`)).toEqual(['Show 7 more calls', 'false', true])
  await p.click('Show 7 more calls')
  await p.until(`document.querySelectorAll('.calls > li').length === 12 && document.querySelectorAll('.calls .verified').length === 12`, 'every call')
  // As bytes: what each call sends, in full, to check against another source.
  await p.click('Raw')
  expect(await p.js(`return ${rows}`)).toEqual(calls.map((c, i) => `${i + 1} ${c.data}`))
  await p.click('Decoded')
  await p.click('Show fewer')
  await p.until(`document.querySelectorAll('.calls > li').length === 5`, 'the list folded again')
  // An address in a call is copied by clicking it.
  await p.js(`document.querySelector('.calls .tap').click()`)
  expect(await p.copied()).toBe(VAULT)
}, 60_000)
