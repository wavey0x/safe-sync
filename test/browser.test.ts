// The app itself, built from src and driven in headless Chrome, through the same entry points people use: compose a
// batch, open its link, sign or approve, paste links back, execute. Each person has a browser context of their own.
// On the simple sandbox (a 2-of-2 Safe on three local chains, one made 3-of-3); the mock Safe service logs every request,
// and the link and on-chain batches must send none. Needs anvil, and CHROME set to a Chrome or Chromium binary.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { createWalletClient, encodeFunctionData, getAddress, http, parseAbi, publicActions, toFunctionSelector, type Address, type Hex } from 'viem'
import { build } from '../scripts/build'
import { compactBatches } from '../src/compact'
import { createAccess, openLink, openRoomBatch, readAccess, roomKeys, sealLink, sealProof } from '../src/private'
import { batchId, batchKey, decodeBatch, encodeBatch, execData, normalizeSig, pack, packMultiSend, parseActions, prepareTarget, readSafe, safeTxHash, short, walletTypedData, type Batch, type Tx } from '../src/safe'
import { approveData, encodeSigs, fileText, MAX_MESSAGE, readFile, signaturesFor } from '../src/sharing'
import { repoLink } from '../src/verified'
import { startChrome, type Page } from './chrome'
import { ACCOUNTS, SIMPLE_CHAIN_IDS, startSandbox, type Sandbox } from './sandbox'
import { createRoom } from '../src/rooms'

type Account = (typeof ACCOUNTS)[number]
const [A0, A1, , , A4, , EXECUTOR] = ACCOUNTS
const [ONE, TWO, THREE] = SIMPLE_CHAIN_IDS
const hashSelector = toFunctionSelector('getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256)')
const simulateSelector = toFunctionSelector('simulateAndRevert(address,bytes)')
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

async function unlock(p: Page, code: string) {
  await p.until("document.querySelector('#batch-credential')", 'the access code prompt')
  await p.type('#batch-credential', code)
  await p.click('Unlock batch')
  await p.until("document.querySelector('.batch .fingerprint')", 'the unlocked batch')
}

/** Picks the sandbox wallet's account and connects it (after a reload, the app may reconnect the wallet by itself). */
async function connect(p: Page, a: Account) {
  await p.js(`const s = document.querySelector('html > div select'); s.value = ${JSON.stringify(a.address)}; s.dispatchEvent(new Event('change'))`)
  await p.until(`document.querySelector('.wallet .account') || ${p.button('Connect wallet')}`, 'Connect wallet')
  if (!(await p.js(`return !!document.querySelector('.wallet .account')`))) await p.click('Connect wallet')
  await p.until(`document.querySelector('.wallet .account')?.textContent.toLowerCase().includes(${JSON.stringify(a.address.slice(0, 6).toLowerCase())})`, `the wallet as ${a.address}`)
  expect(await p.js("return document.querySelectorAll('.wallet').length")).toBe(1)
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
async function holdRpc(p: Page, rpc: string, selector?: string) {
  const paused: string[] = []
  let holding = true
  p.on('Fetch.requestPaused', ({ requestId, request }) => holding && (!selector || request.postData?.includes(selector))
    ? paused.push(requestId) : p.cdp('Fetch.continueRequest', { requestId }))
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
Storage.prototype.setItem = function (k, v) { if (/^safesync:(link-proof|private):/.test(String(k))) throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v) }`
const refreshRow = (p: Page, chainId: number) => p.js(`document.querySelector('button[aria-label="Read Chain ${chainId} again"], button[aria-label="Refresh Chain ${chainId}"]').click()`)

/** Read the count separately from any Execute button beside it, or the row's status if there's no count. */
const counts = (p: Page, want: string[]) => p.until(`JSON.stringify([...document.querySelectorAll('table.list tbody tr:not(.details) td.grow-cell')]
  .map(td => (td.querySelector('.count') ?? td).innerText.trim().split('\\n')[0])) === ${JSON.stringify(JSON.stringify(want))}`, `the rows to read ${want.join(', ')}`)

const signerCounts = (p: Page): Promise<string> => p.js("return document.querySelector('.checklist .signed-head .signature-counts')?.textContent")

test.skipIf(!enabled)('draft links prefill Action, then Review makes only the requested owner swap for each chain', async () => {
  const p = await chrome.page(), requests = await observeRequests(p)
  sb.service.requests.length = 0
  const line = `swap ${A0.address} ${ACCOUNTS[2].address}`
  const unrelated = await holdRpc(p, sb.rpc[TWO])
  await p.go(`${app}#draft/${ONE},${THREE}:${sb.team}/${line.replaceAll(' ', '%20')}/signing%20link`)
  await p.until(p.button('Review 2 Safes'), 'the two named Safes ready on Action')
  expect(await p.js(`return [document.querySelector('.payload textarea').value, document.querySelector('.signing .on').textContent.trim(),
    document.querySelector('.p-safes .tap').textContent, [...document.querySelectorAll('.p-safes .chip')].map(c => c.textContent.trim()),
    location.hash, JSON.parse(localStorage.getItem('safesync:draft')), !!document.querySelector('.share-review')]`))
    .toEqual([line, 'Private via URL', sb.team, [`Chain ${ONE}`, `Chain ${THREE}`], '', { signing: 'link' }, false])
  expect(unrelated.held()).toBe(0)
  await unrelated.release()
  await checkNoOverflow(p)
  await p.click('Review 2 Safes')
  await p.click('Cancel')
  await p.until(p.button('Review 2 Safes'), 'cancel returns to Action')
  expect(requests.some(r => r.body.includes(hashSelector) || r.body.includes(simulateSelector))).toBe(false)
  await p.click('Review 2 Safes')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'the reviewed swap')
  const batch = await decodeBatch(await p.js("return document.querySelector('.share-review a').hash.slice(1)"))
  expect(batch.signing).toBe('link')
  expect(batch.txs).toEqual(await build3([ONE, THREE], line))
  expect(batch.txs.every(tx => tx.operation === 0 && tx.to === sb.team)).toBe(true)
  expect(sb.service.requests).toEqual([])
  await p.click('← Back')
  await p.until("document.querySelector('.payload textarea')", 'the editable draft again')
  await p.type('.payload textarea', 'threshold 2')
  await p.click('Review 2 Safes')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a') && /1 already in sync/.test(document.body.innerText)", 'one completed change skipped')
  await p.click('← Back')
  await p.until("document.querySelector('.payload textarea')?.value === 'threshold 2'", 'edits kept after Back')
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('large reviews use both local encoders and produce the same link if a worker fails', async () => {
  const lines = Array.from({ length: 50 }, () => A1.address)
  const expected = await build3([ONE], lines.join('\n'))
  for (const mode of ['parallel', 'failed', 'blocked', 'cold', 'corrupt', 'stalled']) {
    const p = await chrome.page()
    await p.go(`${app}#draft/${ONE}:${sb.team}/${lines.join('/')}/signing%20link`)
    await p.until(p.button('Review 1 Safe'), 'a large draft')
    await p.js(`
      Object.defineProperty(navigator, 'hardwareConcurrency', { value: 4 })
      const mode = ${JSON.stringify(mode)}
      window.trials = { ready: 0, jobs: [], replies: 0, stopped: 0 }
      window.Worker = class extends Worker {
        constructor(...args) {
          if (mode === 'blocked') throw new Error('Workers disabled')
          super(...args)
          this.addEventListener('message', e => {
            if (mode === 'cold') return e.stopImmediatePropagation()
            if (mode === 'corrupt' && e.data.compact) e.data.compact = 'bad'
            if (e.data === 'ready') trials.ready++
            else trials.replies++
          })
        }
        postMessage(msg) {
          trials.jobs.push(msg.version)
          if (mode === 'failed' && msg.version === 4) throw new Error('Failed to send')
          if (mode === 'stalled' && msg.version === 4) return
          super.postMessage(msg)
        }
        terminate() { trials.stopped++; super.terminate() }
      }`)
    const warm = mode !== 'blocked' && mode !== 'cold'
    const hold = warm ? await holdRpc(p, sb.rpc[ONE], hashSelector) : undefined
    await p.click('Review 1 Safe')
    await p.confirmRpc('Simulate')
    if (hold) {
      try { await p.until('trials.ready === 2', 'both compression workers', 5000) }
      finally { await hold.release() }
    }
    await p.until("document.querySelector('.share-review a')", 'the reviewed link', 8000)
    const encoded = await p.js("return document.querySelector('.share-review a').hash.slice(1)")
    const batch = await decodeBatch(encoded)
    expect(batch.txs).toEqual(expected)
    expect(encoded).toBe(await encodeBatch(batch))
    const { jobs, replies, stopped } = await p.js('return trials')
    expect(jobs).toEqual(warm ? [3, 4] : [])
    if (mode === 'parallel') expect(replies).toBe(2)
    expect(stopped).toBe(mode === 'failed' || mode === 'stalled' ? 2 : 0)
    await leave(p)
  }
}, 45_000)

test.skipIf(!enabled)('fresh discovery and private drafts skip the Safe service and remembered wallet', async () => {
  const p = await chrome.page()
  // Initialize sandbox storage without a background Safe lookup that could save a draft again.
  await p.go(app + '#private/fixture')
  await p.js("localStorage.removeItem('safesync:draft'); localStorage.setItem('safesync:wallet', JSON.stringify('local.safesync.sandbox'))")
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.walletRequests = []
    window.addEventListener('eip6963:announceProvider', ({ detail: { provider } }) => {
      if (provider.tracked) return
      provider.tracked = true
      const request = provider.request
      provider.request = args => { window.walletRequests.push(args.method); return request(args) }
    })` })
  const method = () => p.js("return document.querySelector('.signing .on').textContent.trim()")
  const walletRequests = () => p.js('return window.walletRequests')
  sb.service.requests.length = 0
  await p.go(app)
  await p.type('[data-address="0"]', sb.team)
  await p.click('Continue with 3 Safes')
  expect(await method()).toBe('Safe API')
  expect(await walletRequests()).toEqual([])
  await p.click('Build transaction')
  expect(await method()).toBe('Private via URL')
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")).toEqual({ signing: 'link' })
  // A marker left by a private draft is a fresh start. A real saved draft still has a selection.
  await p.go(app)
  await p.type('[data-address="0"]', sb.team)
  await p.click('Continue with 3 Safes')
  expect(await method()).toBe('Safe API')
  expect(await walletRequests()).toEqual([])
  expect(sb.service.requests).toEqual([])
  // An unsigned import overrides a saved service draft before wallet discovery.
  const draft = `${app}#draft/${ONE}:${sb.team}/${sb.team}%20getThreshold()`
  await p.go(draft)
  await p.until(p.button('Review 1 Safe'), 'a draft without a signing line')
  expect(await method()).toBe('Private via URL')
  await p.click('Manage owners')
  expect(await method()).toBe('Safe API')
  expect(await p.js("return localStorage.getItem('safesync:draft')")).not.toContain('getThreshold()')
  await p.click('Build transaction')
  expect(await method()).toBe('Private via URL')
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")).toEqual({ signing: 'link' })
  await p.click('Review 1 Safe')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'a private signing link')
  expect(await walletRequests()).toEqual([])
  const link = await p.js("return document.querySelector('.share-review a').href")
  expect((await decodeBatch(link.split('#')[1])).signing).toBe('link')
  await p.go(link)
  await p.until("document.querySelector('.signature-counts')?.innerText === '0 of 2 signed'", 'the unsigned single Safe')
  expect(await walletRequests()).toEqual([])
  expect(sb.service.requests).toEqual([])
  await p.click('Connect wallet')
  await p.until("document.querySelector('.wallet .account')", 'a deliberate connection')
  expect(await walletRequests()).toContain('eth_requestAccounts')
  expect(sb.service.requests).toEqual([])
  await p.go(draft + '/signing%20service')
  await p.until("document.querySelector('.wallet .account')", 'the remembered wallet on an explicit service draft')
  expect(await method()).toBe('Safe API')
  expect(await walletRequests()).toContain('eth_accounts')
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('signing preferences follow the action through Back and reload without saving private edits', async () => {
  const p = await chrome.page()
  await p.go(app + '#private/fixture')
  await p.js("localStorage.removeItem('safesync:draft')")
  await p.go(app)
  await p.type('[data-address="0"]', sb.team)
  await p.click('Continue with 3 Safes')
  const method = () => p.js("return document.querySelector('.signing .on').textContent.trim()")
  const saved = () => p.js("return localStorage.getItem('safesync:draft')")
  const payload = `${sb.team} setName(string) "private-test-input"`
  sb.service.requests.length = 0
  await p.click('Build transaction')
  expect(await method()).toBe('Private via URL')
  await p.type('.payload textarea', payload)
  await p.until(p.button('Review 3 Safes'), 'private calls loaded')
  await p.click('Manage owners')
  expect(await method()).toBe('Safe API')
  expect(await saved()).not.toContain('private-test-input')
  expect(JSON.parse(await saved()).loaded).toBeUndefined()
  await p.click('Approve on-chain')
  await p.click('Safe API')
  await p.click('Build transaction')
  expect(await method()).toBe('Private via URL')
  expect(await p.js("return document.querySelector('.payload textarea').value")).toBe(payload)
  await p.click('← Back')
  await p.click('Continue with 3 Safes')
  expect(await method()).toBe('Private via URL')
  expect(sb.service.requests).toEqual([])
  await p.click('Approve on-chain')
  expect(await saved()).not.toContain('private-test-input')
  await p.click('Manage owners')
  expect(await method()).toBe('Safe API')
  await p.go(app)
  await p.click('Continue with 3 Safes')
  expect(await method()).toBe('Safe API')
  await p.click('Build transaction')
  expect(await method()).toBe('Approve on-chain')
  expect(await p.js("return document.querySelector('.payload textarea').value")).toBe('')
  await p.click('Manage owners')
  await p.click('Private via URL')
  await p.click('Add owner')
  await p.type('[data-owner="2"]', ACCOUNTS[5].address)
  await p.click('Build transaction')
  expect(await method()).toBe('Approve on-chain')
  expect(await saved()).not.toContain(ACCOUNTS[5].address)
  await p.click('Manage owners')
  expect(await method()).toBe('Private via URL')
  expect(await p.js(`return document.querySelector('[data-owner="2"]').value`)).toBe(ACCOUNTS[5].address)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('service draft text pastes into the first address field and Payload, retaining scope on reload and rejecting incomplete imports', async () => {
  const p = await chrome.page()
  await p.go(app)
  await p.until(p.button('Continue with 3 Safes'), 'the saved selection')
  await p.click('Clear address')
  const line = `${sb.team} getThreshold()`, text = `${TWO}:${sb.team}\n${line}\nsigning service`
  const paste = (selector: string, text: string) => p.js(`const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', ${JSON.stringify(text)});
    return !document.querySelector('${selector}').dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles: true, cancelable: true}))`)
  expect(await paste('[data-address="0"]', text)).toBe(true)
  await p.until(p.button('Review 1 Safe'), 'a complete pasted draft requesting Safe API')
  const draft = () => p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")
  expect(await draft()).toMatchObject({ mode: 'replicate', signing: 'service', source: line, requested: [{ chainId: TWO, safe: sb.team }], nonces: {} })
  expect(await p.js("return document.querySelector('.signing .on').textContent.trim()")).toBe('Safe API')
  const saved = await draft()
  await p.cdp('Page.reload')
  await p.until(p.button('Review 1 Safe'), 'only the requested destination after reload')
  await p.click('Review 1 Safe')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'the call built without entering an address or chain again')
  const batch = await decodeBatch(await p.js("return document.querySelector('.share-review a').hash.slice(1)"))
  expect(batch.txs).toEqual(await build3([TWO], line))
  await p.click('← Back')
  await p.until(p.button('Review 1 Safe'), 'return to the working draft')
  expect(await paste('.payload textarea', `${text}\nnot an action`)).toBe(true)
  await p.until("document.querySelector('.errors')?.innerText.includes('\\\"not an action\\\"')", 'the unrecognized line quoted')
  expect(await draft()).toEqual(saved)
  expect(await p.js("return document.querySelector('.footer .primary').disabled && document.querySelector('.stages .stage:last-child').disabled")).toBe(true)
  await p.type('.payload textarea', `${sb.team} setName(string) "one/two#three"`)
  await p.until(p.button('Review 1 Safe'), 'a quoted hash in an edited action is not a signing link')
  expect(await paste('.payload textarea', `${ONE},${THREE}:${sb.team}\n${A1.address} value=1000\nsigning onchain`)).toBe(true)
  await p.until(p.button('Review 2 Safes'), 'the replacement draft in Payload')
  expect(await p.js("return [document.querySelector('.payload textarea').value, document.querySelector('.signing .on').textContent.trim()]"))
    .toEqual([`${A1.address} value=1000`, 'Approve on-chain'])
  const replacement = await draft()
  await p.go(`${app}#draft/${TWO}:${sb.team}/threshold%202/signing%20bad`)
  await p.until("document.querySelector('.errors')?.innerText.includes('signing bad') && document.querySelector('.pick.network')", 'bad link rejected')
  expect(await draft()).toEqual(replacement)
  await p.click('Clear address')
  await p.js(`navigator.clipboard.readText = async () => ${JSON.stringify(text)}`)
  await p.click('Paste')
  await p.until(p.button('Review 1 Safe'), 'Paste button imports the same plain text')
  expect((await draft()).source).toBe(line)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('a missing draft Safe and a failed preflight both prevent a partial signing link', async () => {
  const p = await chrome.page()
  await p.go(`${app}#draft/${ONE}:${sb.team}/${TWO}:${A4.address}/add%20${ACCOUNTS[2].address}/signing%20link`)
  await p.until(p.button('Exclude'), 'the missing Safe is called out')
  expect(await p.js("return document.querySelector('.p-safes').innerText")).toContain(`Chain ${TWO} · No Safe found`)
  expect(await p.js("return document.querySelector('.footer .primary').disabled && document.querySelector('.stages .stage:last-child').disabled")).toBe(true)
  await checkNoOverflow(p)
  await p.click('Exclude')
  await p.click('Review 1 Safe')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'the remaining Safe explicitly selected')
  await p.click('← Back')
  await p.until(p.button('Review 1 Safe'), 'return to Action')
  // A4 is already on the third Safe, while this swap is valid on the first.
  await p.type('.payload textarea', `${app}#draft/${ONE},${THREE}:${sb.team}/swap%20${A0.address}%20${A4.address}/signing%20link`)
  await p.click('Review 2 Safes')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.errors')?.innerText.includes('deselect')", 'a partial batch is blocked')
  expect(await p.text()).toContain('already an owner')
  expect(await p.js("return [...document.querySelectorAll('.change .targets .chip')].map(el => el.dataset.tip)")).toEqual([`Chain ${ONE}`])
  expect(await p.js("return !!document.querySelector('.share-review')")).toBe(false)
  await p.js("document.querySelector('.stages .stage').click()")
  await p.until("document.querySelectorAll('.pick.network').length === 2", 'the two specified chains')
  await p.js("document.querySelectorAll('.pick.network')[1].click()")
  await p.click('Continue with 1 Safe')
  await p.click('Review 1 Safe')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'the chosen chain alone')
  const batch = await decodeBatch(await p.js("return document.querySelector('.share-review a').hash.slice(1)"))
  expect(batch.txs.map(t => t.chainId)).toEqual([ONE])
  await leave(p)
}, 45_000)

test.skipIf(!enabled || !process.env.ROOMS_PORT)('signing room: local app, encrypted retries across reload, verified readback and fresh executor', async () => {
  const proposer = await chrome.page(), owner = await chrome.page(), executor = await chrome.page()
  sb.service.requests.length = 0
  for (const p of [proposer, owner, executor]) {
    await p.cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    // Keep the app and Worker on separate origins. Only replace the relay host in this test.
    await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      const original = window.fetch
      window.requests = []
      window.fetch = async (url, init) => {
        if (!String(url).startsWith('https://safe-sync-rooms.wavey.info/')) return original(url, init)
        const path = new URL(url).pathname
        requests.push({ path, body: JSON.parse(init.body) })
        if (path.endsWith('/add') && window.fail) return new Response('', { status: 503 })
        if (path.endsWith('/add') && window.drop) return Response.json({})
        const result = await original('http://127.0.0.1:${process.env.ROOMS_PORT}' + path, init)
        const body = await result.json()
        if (path.endsWith('/open') && window.substitute) body.batch = 'A'.repeat(100)
        if (path.endsWith('/read') && window.junk && body.records?.length) {
          body.records.splice(1, 0, null, 'A'.repeat(127), 'xxx')
          window.junk = false
        }
        return Response.json(body, { status: result.status })
      }
    ` })
  }
  await proposer.go(app)
  await proposer.click('Continue with 3 Safes')
  await proposer.click('Review 3 Safes')
  await proposer.confirmRpc('Simulate')
  await proposer.until(proposer.button('Create room'), 'explicit room creation')
  await checkNoOverflow(proposer)
  expect(await proposer.js('return requests')).toEqual([])
  const encoded = await proposer.js("return document.querySelector('.share-review a').hash.slice(1)")
  await proposer.click('Create room')
  await proposer.click('Copy link')
  const link = await proposer.copied(), fragment = new URL(link).hash
  expect(link).toMatch(/^https:\/\/safe-sync\.wavey\.info\/#r\/[A-Za-z0-9_-]{22}$/)
  const start = await proposer.js("return requests[0].body")
  expect(Object.keys(start).sort()).toEqual(['batch', 'id'])
  expect(start.batch).not.toBe(encoded)
  expect(JSON.stringify(start)).not.toContain(fragment.slice(3))
  // A link holder can post well-formed ciphertext. Only current Safe owners count.
  const { lock } = await openRoomBatch(await roomKeys(fragment.slice(3)), start.batch)
  const tx = (await decodeBatch(encoded)).txs[0]
  const wrongOwner = await EXECUTOR.sign({ hash: safeTxHash(tx) })
  const record = await sealProof(lock, 0, wrongOwner)
  const posted = await fetch('http://127.0.0.1:' + process.env.ROOMS_PORT + '/api/rooms/add', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: start.id, record }),
  })
  expect(posted.status).toBe(200)
  await owner.go(app)
  await owner.type('[data-address="0"]', link)
  await counts(owner, ['0/2', '0/2', '0/3'])
  await owner.until("document.body.innerText.includes('Excluded signatures')", 'non-owner excluded')
  await owner.js('window.fail = true')
  await connect(owner, A0)
  await owner.click('Sign 3')
  await owner.confirmRpc('Sign')
  const stored = "Object.keys(localStorage).filter(k => k.startsWith('safesync:room:')).map(k => localStorage[k]).sort()"
  const sent = "requests.filter(x => x.path.endsWith('/add')).map(x => x.body.record)"
  await owner.until(`${sent}.length >= 3 && document.querySelector('.room-notice')?.innerText.includes('3 signatures not shared')`, 'failed uploads')
  const records: string[] = await owner.js('return ' + stored)
  expect(records).toHaveLength(3)
  expect(records.every(r => r.length === 127)).toBe(true)
  expect(await owner.js('return ' + sent + '.slice(0,3).sort()')).toEqual(records)
  expect(await owner.js('return JSON.stringify(localStorage)')).not.toContain(fragment.slice(3))
  await checkNoOverflow(owner)
  // Even a 200 without a stored record must leave the local outbox intact.
  await owner.js('window.fail = false; window.drop = true')
  await owner.click('Retry')
  await owner.until(`${sent}.length >= 6 && ${owner.button('Retry')}`, 'POSTs acknowledged without readback')
  expect(await owner.js('return ' + stored)).toEqual(records)
  expect(await owner.js("return document.querySelector('.room-notice').innerText")).toContain('not shared')
  await leave(owner)
  await owner.go(app + fragment)
  await owner.until(`${sent}.length >= 3 && !${stored}.length && !document.querySelector('.room-notice')`, 'automatic retry after reopening')
  expect(await owner.js('return ' + sent + '.sort()')).toEqual(records)
  expect(await owner.js('return ' + stored)).toEqual([])
  await proposer.js("window.dispatchEvent(new Event('focus'))")
  await counts(proposer, ['1/2', '1/2', '1/3'])
  await connect(proposer, A1)
  await proposer.click('Sign 3')
  await proposer.confirmRpc('Sign')
  await proposer.until("document.querySelector('.flow-stages li:nth-child(2).done') && document.querySelector('.step-note')?.innerText === 'Shared'", 'all signatures shared')
  await owner.js("window.dispatchEvent(new Event('focus'))")
  await counts(owner, ['2/2', '2/2', '2/3'])
  await executor.cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.junk = true' })
  await executor.go(app + fragment)
  await counts(executor, ['2/2', '2/2', '2/3'])
  await executor.click('Copy link')
  expect(await executor.copied()).toBe(link)
  expect(await here(owner)).toBe(app + fragment)
  expect(await here(proposer)).toBe(app + fragment)
  await executor.cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.substitute = true' })
  await executor.go(app + fragment)
  await executor.until("document.body.innerText.includes('Room does not match this link')", 'room authentication')
  expect(await executor.js("return !!document.querySelector('.checklist')")).toBe(false)
  await executor.go(app + fragment.slice(0, -1))
  await executor.until("document.body.innerText.includes('This link is incomplete. Ask for it again.')", 'truncated room link')
  expect(await executor.js('return requests')).toEqual([])
  expect(sb.service.requests).toEqual([])
  await Promise.all([proposer, owner, executor].map(leave))
}, 90000)

test.skipIf(!enabled)('signatures by link: composed without the service, signed in two browsers, merged in either order, executed by a third', async () => {
  // The proposer chose Private via URL before Review (the draft has it), so preparing asks the service nothing.
  const proposer = await chrome.page()
  await proposer.go(app)
  await proposer.click('Continue with 3 Safes')
  await proposer.until(`document.querySelector('.signing .seg.on')?.textContent.trim() === 'Private via URL'`, 'the approval method on Action')
  await proposer.click('Review 3 Safes')
  await proposer.confirmRpc('Simulate')
  await proposer.until(`/3 ready to sign/.test(document.body.innerText) && !document.querySelector('main .spin')`, 'the review')
  expect(await proposer.js("return document.querySelector('#protect-link').checked")).toBe(false)
  expect(await proposer.text()).not.toMatch(/Anyone with|Link privacy options|Copy fingerprint|Copy access code/)
  await proposer.js("document.querySelector('#protect-link').click()")
  await proposer.until(proposer.button('Copy access code'), 'the optional encrypted link')
  await checkNoOverflow(proposer)
  // Why nonces need agreeing on without the service is a hover away, not a paragraph.
  expect(await proposer.js(`return document.querySelector('.review-method .info')?.dataset.tip`)).toContain("Each Safe's on-chain nonce is used")
  expect(await proposer.text()).not.toContain('on-chain nonce is used')
  expect(await proposer.js(`return !!document.querySelector('button[aria-label="Save as file"]')`)).toBe(false) // a link this short is only copied
  await proposer.click('Copy signing link')
  const link = await proposer.copied()
  expect(await proposer.js("return document.querySelector('.share-review .copy-confirm').textContent")).toBe('Copied!')
  await proposer.click('Copy access code')
  const code = await proposer.copied(), access = await readAccess(code)
  expect(await proposer.js("return [...document.querySelectorAll('.share-review .copy-face')].map(b => b.innerText)")).toEqual(['Copied!', 'Copy signing link'])
  expect(link).toContain('#private/')
  expect(link).not.toContain(code)
  const batch = await decodeBatch((await openLink(access, link.split('#')[1])).batch)
  expect(batch.signing).toBe('link')

  // Two owners open their own copies of the link in fresh browsers, read how their signature will travel, sign, and copy
  // a signed link. A1's browser won't store them.
  const sign = async (a: Account, noStore = false) => {
    const p = await chrome.page()
    if (noStore) await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: NO_SIG_STORE })
    await p.go(link)
    await unlock(p, code)
    expect(await p.js(`return !!document.querySelector('.batch [aria-label="Protected by an access code"]')`)).toBe(true)
    expect(await p.text()).not.toContain('Copy access code')
    await p.click('Batch details')
    expect(await p.text()).toContain('only if you choose')
    expect(await p.text()).toContain('Copy access code')
    await p.click('Batch details')
    expect(await p.js(`return !!${p.button('Edit')}`)).toBe(false)
    expect(await p.js(`return !!document.querySelector('.signature-input') || !!document.querySelector('button[aria-label="Save as file"]')`)).toBe(false)
    expect(await p.text()).not.toContain('Save signed batch')
    // The heading counts people once. Each row has its own threshold.
    await counts(p, ['0/2', '0/2', '0/3'])
    expect(await signerCounts(p)).toBe('0 signers')
    expect(await p.js("return !!document.querySelector('.card.sticky .signed-by')")).toBe(false)
    // Each Safe's row says the nonce its transaction is signed for, without opening it.
    expect(await p.js(`return [...document.querySelectorAll('table.list tbody tr:not(.details) .nonce')].map(e => e.textContent.trim())`)).toEqual(batch.txs.map(tx => `nonce ${tx.nonce}`))
    await connect(p, a)
    const entries = await p.js('return history.length')
    await p.click('Sign 3')
    await p.confirmRpc('Sign')
    await p.until("document.querySelector('.flow-stages li:nth-child(2).done')", 'three signatures')
    expect(await p.js("return !!document.querySelector('.sticky [role=progressbar]')")).toBe(false)
    // Beside the result: what's known here, and that the page's address holds it, in place of the link opened.
    const text = await p.text()
    expect(await signerCounts(p)).toBe('1 signer')
    expect(await p.js("return document.getElementById('signers').hidden")).toBe(true)
    await p.click('1 signer')
    expect(await p.js(`return [...document.querySelectorAll('.signers .signer .tap')].map(e => e.dataset.tip.toLowerCase())`)).toEqual([a.address.toLowerCase()])
    if (noStore) expect(text).toContain('Storage unavailable')
    await p.until(`location.href !== ${JSON.stringify(link)}`, 'the signatures in the address bar')
    expect(await p.js('return history.length')).toBe(entries)
    await p.until(`document.querySelector('button[aria-label="Copy signed link"]:not(:disabled)')`, 'a copyable link')
    await p.js(`document.querySelector('button[aria-label="Copy signed link"]').click()`)
    const signed = await p.copied()
    expect(signed).toBe(await here(p))
    return { p, signed }
  }
  const a0 = await sign(A0), a1 = await sign(A1, true)
  expect(a0.signed).toContain('#private/')
  expect(a0.signed).not.toContain(code)
  expect((await openLink(access, a0.signed.split('#')[1])).sigs).toBeDefined()
  // Opening the original again, A0's browser has them, apart from the store an ordinary link uploads from, and its
  // address bar holds them again.
  await a0.p.go(link)
  await unlock(a0.p, code)
  await connect(a0.p, A0)
  await a0.p.until(`document.querySelector('.flow-stages li:nth-child(2).done') && location.href !== ${JSON.stringify(link)}`, 'the signatures after a reload')
  expect(await openLink(access, (await here(a0.p)).split('#')[1])).toEqual(await openLink(access, a0.signed.split('#')[1]))
  const keys: string[] = await a0.p.js('return Object.keys(localStorage)')
  expect(keys.filter(k => k.startsWith('safesync:link-proof:'))).toEqual([])
  expect(keys.filter(k => k.startsWith(access.storage))).toHaveLength(3)
  expect(await a0.p.js('return JSON.stringify(localStorage)')).not.toContain(code)
  expect(keys.filter(k => k.startsWith('safesync:sig:'))).toEqual([])

  // Whoever gathers them opens one returned link and pastes the other, in either order, without connecting a wallet.
  const merge = async (open: string, then: string) => {
    const p = await chrome.page()
    await p.go(open)
    await unlock(p, code)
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
  await unlock(opener, code)
  await counts(opener, ['1/2', '1/2', '1/3'])
  await opener.go(a1.signed)
  await unlock(opener, code)
  await counts(opener, ['2/2', '2/2', '2/3'])
  expect(await signerCounts(opener)).toBe('2 signers')
  await opener.click('2 signers')
  expect(await opener.js("return document.querySelectorAll('.signers .signer').length")).toBe(2)
  const coordinator = await merge(a0.signed, a1.signed)
  await counts(coordinator, ['2/2', '2/2', '2/3'])
  // Another batch's link is turned away.
  const other: Batch = { ...batch, txs: batch.txs.slice(0, 2) }
  await openPaste(coordinator)
  const otherBytes = await encodeBatch(other)
  await coordinator.type(PASTE, `${app}#${await sealLink(await createAccess(otherBytes), otherBytes)}`)
  await coordinator.js(`document.querySelector('${PASTE}').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`)
  await coordinator.until(`/access code does not match/.test(document.body.innerText)`, 'the other batch refused')
  // Still without a wallet, the coordinator copies one link with both; a browser that has never seen the batch opens it.
  const merged = await copyLinkOf(coordinator)
  const executor = await chrome.page()
  await executor.go(merged)
  await unlock(executor, code)
  await executor.click('2 signers')
  expect(await executor.js("return document.querySelectorAll('.signers .signer').length")).toBe(2)
  await counts(executor, ['2/2', '2/2', '2/3'])

  // Only the two Safes at their threshold execute, by an account that owns neither.
  await connect(executor, EXECUTOR)
  await executor.click('Queue all executions')
  await executor.confirmRpc('Execute')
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
  await p0.until(`document.querySelector('.verify-toggle')?.innerText === 'On-chain'`, 'the signing method')
  await p0.click('On-chain details')
  expect(await p0.js("return document.querySelector('#batch-verification').innerText")).toContain('public and costs gas')
  await p0.click('On-chain details')
  await connect(p0, A0)
  await anvil(TWO, 'evm_setAutomine', [false])
  // Capture the review at the wallet handoff, before the fast sandbox confirms it.
  await p0.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 800, deviceScaleFactor: 1, mobile: false })
  await p0.js(`const send = window.fetch
    window.fetch = (...args) => {
      if (args[1]?.body?.includes('"eth_sendTransaction"')) {
        const panel = document.querySelector('.current')
        window.approval = panel?.textContent
        window.approvalFits = panel && panel.scrollWidth <= panel.clientWidth && document.documentElement.scrollWidth <= innerWidth
      }
      return send(...args)
    }`)
  await p0.click('Approve 2')
  expect(await p0.js("return !!document.querySelector('.rpc-consent[aria-describedby], .rpc-consent .warn')")).toBe(false)
  await p0.confirmRpc('Approve')
  await p0.until(`document.querySelector('.flow-stages li:nth-child(2).done') && /Confirming/.test(document.body.innerText)`, 'two approvals sent')
  const approval = await p0.js('return window.approval')
  expect(await p0.js('return window.approvalFits')).toBe(true)
  await p0.cdp('Emulation.clearDeviceMetricsOverride')
  for (const value of [A0.address, sb.team, safeTxHash(txs[1]), 'approveHash(safeTxHash)', ' wei']) expect(approval).toContain(value)
  // A reload goes on waiting for it, and offers nothing to approve again.
  await p0.go(link)
  await connect(p0, A0)
  await p0.until(`document.querySelector('.ico.pending') && /Confirming/.test(document.body.innerText)`, 'the approval still on its way')
  expect(await p0.js(`return !${p0.button('Approve 1 of 2')} && !${p0.button('Approve 2')}`)).toBe(true)
  await counts(p0, ['1/2', '0/2'])
  // In the same page, another link and back: the row shown now follows the approval on its way. When the RPC fails to give
  // its receipt, it stays held (nothing to approve again) and the row says so; a refresh then finds it on the Safe.
  const away: Batch = { title: 'Away', created: Date.now(), txs: txs.slice(0, 1), labels: {}, src: null, signing: 'link' }
  await p0.js(`location.hash = ${JSON.stringify(await encodeBatch(away))}`)
  await p0.until(`document.querySelector('.fingerprint')?.textContent === ${JSON.stringify(batchId(away))}`, 'the other link')
  await p0.js(`location.hash = ${JSON.stringify(frag)}`)
  await p0.until(`document.querySelector('.ico.pending') && /Confirming/.test(document.body.innerText)`, 'the approval followed again')
  const restore = await failRpc(p0, sb.rpc[TWO], 'eth_getTransactionReceipt')
  await anvil(TWO, 'evm_mine'); await anvil(TWO, 'evm_setAutomine', [true])
  await p0.until(`/Your approval isn't confirmed/.test(document.body.innerText)`, 'the receipt it couldn\'t get')
  expect(await p0.js(`return !${p0.button('Approve 1 of 2')}`)).toBe(true)
  await restore()
  await refreshRow(p0, TWO)
  await p0.until(`!/Confirming/.test(document.body.innerText) && !document.querySelector('.ico.pending')`, 'the approval confirmed')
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
  await p1.click('Approve 1 of 2')
  await p1.confirmRpc('Approve')
  await p1.until(`/Confirming/.test(document.body.innerText)`, 'the approval sent')
  const sent: Hex = await p1.js(`return JSON.parse(localStorage.getItem('safesync:approving:${safeTxHash(txs[1])}'))[${JSON.stringify(A1.address.toLowerCase())}]`)
  await anvil(TWO, 'anvil_dropTransaction', [sent]); await anvil(TWO, 'evm_setAutomine', [true])
  await refreshRow(p1, TWO)
  await p1.click('It was dropped: approve again')
  await p1.js(`const c = document.querySelector('html > div input[type=checkbox]'); c.checked = true; c.dispatchEvent(new Event('change'))`)
  await p1.click('Approve 1 of 2')
  await p1.confirmRpc('Approve')
  await p1.until(`/rejected in your wallet/.test(document.body.innerText) && document.querySelector('.ico.warn[aria-label="Rejected in your wallet"]')`, 'the rejection on its row')
  await p1.until(p1.button('Approve 1 of 2'), 'the row still to approve')

  // An account that owns neither executes the Safe at quorum; the other keeps its nonce.
  const pe = await chrome.page()
  await pe.go(link)
  await connect(pe, EXECUTOR)
  await pe.click('Queue all executions')
  expect(await pe.js("return document.querySelector('dialog #rpc-note.muted')?.textContent")).toContain('simulation and gas estimation')
  expect(await pe.js("return !!document.querySelector('.rpc-consent .warn')")).toBe(false)
  await pe.confirmRpc('Execute')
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
  // Show all steps, the current action, and the full-link shortcut.
  await signedHere.until(signedHere.button('Connect wallet'), 'the card inviting a wallet')
  expect(await signedHere.js(`return [...document.querySelectorAll('.card .flow-stages .step-n')].map(e => e.textContent + ' ' + e.classList[1])`)).toEqual(['1 now', '2 todo', '3 todo'])
  expect(await signedHere.js(`return [...document.querySelectorAll('.flow-buttons button')].map(b => b.innerText)`)).toEqual(['Connect', 'Copy link'])
  // The one action needed now has the light running around it: Connect wallet, then Sign, then Copy link. None is filled.
  const lit = `[...document.querySelectorAll('.card.sticky .glint')].map(b => b.textContent.trim() || b.getAttribute('aria-label'))`
  expect(await signedHere.js(`return ${lit}.concat(document.querySelectorAll('.card.sticky .primary').length)`)).toEqual(['Connect', 0])
  expect(await signedHere.js(`return document.querySelector('button[aria-label="Copy link"]').classList.contains('glint') || !!document.querySelector('.signers')`)).toBe(false)
  expect(await signedHere.js(`return document.querySelector('.share-action').innerText`)).toBe('Copy link')
  await connect(signedHere, A0)
  await signedHere.until(signedHere.button('Sign transaction'), 'Sign')
  expect(await signerCounts(signedHere)).toBe('0 of 3 signed')
  expect(await signedHere.js(`return ${lit}`)).toEqual(['Sign'])
  await signedHere.click('Sign transaction')
  await signedHere.confirmRpc('Sign')
  await signedHere.until(`document.querySelector('.flow-stages li:nth-child(2).done .step-label')?.innerText === 'Signed'`, 'a link signature')
  // Signed, the signature is nowhere but here: sharing the link is the step that stands out, and it is still owed when
  // the link is opened again. Copying the link is what settles it.
  const owed = `document.querySelector('.flow-stages li:last-child.now') && document.querySelector('button[aria-label="Copy signed link"]').classList.contains('glint')`
  await signedHere.until(owed, 'the link still to share')
  expect(await signedHere.js(`return [...document.querySelectorAll('.card .step-n')].map(e => e.textContent + ' ' + e.classList[1])`)).toEqual(['✓ done', '✓ done', '3 now'])
  // Only the full link is offered directly. Raw data takes a deliberate second step.
  expect(await signedHere.js(`return ${lit}`)).toEqual(['Copy signed link'])
  expect(await signedHere.text()).not.toContain('Copy signature only')
  // The connected account gets the same neutral chip as every signer.
  expect(await signerCounts(signedHere)).toBe('1 of 3 signed')
  await signedHere.click('1 of 3 signed')
  expect(await signedHere.js(`return [...document.querySelectorAll('.signers .signer')].map(e => e.className + ' ' + e.querySelector('.tap').dataset.tip)`)).toEqual([`signer ${A0.address}`])
  await signedHere.go(asLink)
  await connect(signedHere, A0)
  await signedHere.until(owed, 'the link still to share on coming back')
  await signedHere.click('Copy signed link')
  await signedHere.until(`document.querySelector('.flow-stages li:last-child.done') && !document.querySelector('button[aria-label="Copy signed link"]').classList.contains('glint')`, 'the link shared')
  expect(await signedHere.js(`return document.querySelector('.share-action').innerText`)).toBe('Copied!')
  const signed = await signedHere.copied()
  expect(sb.service.requests).toEqual([])
  const ordinary: Batch = { title: 'T', created: Date.now(), txs: [tx], labels: {}, src: null }, plain = await encodeBatch(ordinary)
  await signedHere.go(`${app}#${plain}`)
  await connect(signedHere, A0)
  await signedHere.until(signedHere.button('Sign transaction'), 'a signature still to make')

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
  await racer.until(`document.querySelector('.signature-counts')?.innerText === '0 of 3 signed'`, 'no signatures')
  await racer.until(`!document.querySelector('.merge-note')`, 'no merge under way') // the merge for the signed link, had it gone on
  expect(await racer.text()).not.toContain('Added')
  expect(await here(racer)).toBe(`${app}#${plain}`)
  expect(await racer.js(`return Object.keys(localStorage).filter(k => k.startsWith('safesync:sig:') && localStorage.getItem(k) !== '{}')`)).toEqual([])
  expect(sb.service.requests.length).toBeGreaterThan(0) // an ordinary link does read the service
  expect(sb.service.requests.filter(r => !/^(GET|OPTIONS) /.test(r))).toEqual([]) // reads and their CORS preflights only
  // This test opened two service batches. Later link-only tests must work even in a filtered run.
  await leave(signedHere)
  await leave(racer)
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

test.skipIf(!enabled)('a cold Manage owners review recovers a transient proxy ABI, resolution and implementation failure without another click', async () => {
  const p = await chrome.page(), implementation = ACCOUNTS[5].address
  const abi = parseAbi([
    'function changeThreshold(uint256 _threshold)',
    'function addOwnerWithThreshold(address owner, uint256 _threshold)',
    'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
    'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
  ])
  const failures = new Map([
    [`${ONE} ${sb.team} abi,compilation.name`, 502],
    [`${TWO} ${sb.team} proxyResolution`, 504],
    [`${THREE} ${implementation} abi,compilation.name`, 0],
  ])
  const expected = SIMPLE_CHAIN_IDS.flatMap(id => [`${id} ${sb.team} abi,compilation.name`, `${id} ${sb.team} proxyResolution`, `${id} ${implementation} abi,compilation.name`])
  expected.push(...failures.keys())
  const asked = await fakeSourcify(p, (chainId, address, fields) => {
    const key = `${chainId} ${address} ${fields}`, status = failures.get(key)
    if (failures.delete(key)) return status ? { status } : undefined
    const base = { chainId, address, runtimeMatch: 'exact_match' }
    return fields === 'proxyResolution'
      ? { body: { ...base, proxyResolution: { isProxy: true, implementations: [{ address: implementation }] } } }
      : { body: { ...base, abi: address === implementation ? abi : [] } }
  })
  await p.go(app + '#private/fixture')
  await p.js("localStorage.removeItem('safesync:draft')")
  await p.go(app)
  await p.type('[data-address="0"]', sb.team)
  await p.click('Continue with 3 Safes')
  expect(await p.js("return document.querySelector('.signing .on').textContent.trim()")).toBe('Safe API')
  await p.js(`const el = document.querySelector('select[aria-label=Threshold]'); el.value = '1'; el.dispatchEvent(new Event('change'))
    window.unknown = false
    new MutationObserver(() => { if (/Unknown call|Retry lookup/.test(document.querySelector('.review-calls')?.innerText)) window.unknown = true })
      .observe(document.body, { subtree: true, childList: true, characterData: true })`)
  await p.click('Review 3 Safes')
  await p.confirmRpc('Simulate')
  await p.until(`document.querySelector('.share-review a') && document.querySelector('.change') && !document.querySelector('.change .busy')`, 'the first owner review settled')
  expect(await p.js('return window.unknown')).toBe(false)
  const calls = await summaries(p)
  expect(calls.every(c => c.verified > 0 && !c.undecoded && !c.retry)).toBe(true)
  expect(calls.map(c => c.text).join(' ')).toContain('changeThreshold')
  expect(asked.map(askedFor).sort()).toEqual(expected.sort())
  expectPrivate(asked, [toFunctionSelector('changeThreshold(uint256)').slice(2)])
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('browser Forward starts a fresh review after exhausting temporary proxy retries', async () => {
  const p = await chrome.page(), impl = ACCOUNTS[5].address
  let offline = true
  const asked = await fakeSourcify(p, (chainId, address, fields) => {
    const base = { chainId, address, runtimeMatch: 'exact_match' }
    if (fields === 'proxyResolution') return offline ? { status: 502 }
      : { body: { ...base, proxyResolution: { isProxy: true, implementations: [{ address: impl }] } } }
    return { body: { ...base, abi: address === impl ? parseAbi(['function changeThreshold(uint256 _threshold)']) : [] } }
  })
  await p.go(`${app}#draft/${TWO}:${sb.team}/threshold%201/signing%20service`)
  await p.click('Review 1 Safe')
  await p.confirmRpc('Simulate')
  await p.until(p.button('Retry lookup'), 'the temporary error after one automatic retry')
  const initial = [`${TWO} ${sb.team} abi,compilation.name`, `${TWO} ${sb.team} proxyResolution`, `${TWO} ${sb.team} proxyResolution`]
  expect(asked.map(askedFor)).toEqual(initial)
  await p.js('history.back()')
  await p.until(p.button('Review 1 Safe'), 'the original draft')
  offline = false
  await p.js('history.forward()')
  await p.until("document.querySelector('.change .verified')", 'the recovered owner change')
  expect(asked.map(askedFor)).toEqual([...initial, `${TWO} ${sb.team} proxyResolution`, `${TWO} ${impl} abi,compilation.name`])
  await leave(p)
}, 30_000)

const singleton130 = '0x3E5c63644E683549055b9Be8653de26E0B4CD36E'
const ownerAbi = parseAbi([
  'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function changeThreshold(uint256 _threshold)',
])
// The same owner ABI on all three local chains. ONE has a verified proxy and a different implementation.
function ownerRecord(chainId: number, address: string, fields: string): Answer {
  const base = { chainId: String(chainId), address, runtimeMatch: 'exact_match' }
  if (address === sb.team) {
    if (chainId !== ONE) return { status: 404, body: { ...base, match: null, runtimeMatch: null, creationMatch: null } }
    return fields === 'proxyResolution'
      ? { body: { ...base, proxyResolution: { isProxy: true, implementations: [{ address: A4.address }] } } }
      : { body: { ...base, abi: [], compilation: { name: 'SafeProxy' } } }
  }
  if (address !== (chainId === ONE ? A4.address : singleton130)) return { status: 404 }
  const name = chainId === ONE ? 'Safe' : 'SafeL2'
  return { body: { ...base, abi: ownerAbi, compilation: { name } } }
}

function ownerCalls(threshold = 3n) {
  return [
    encodeFunctionData({ abi: ownerAbi, functionName: 'swapOwner', args: [A0.address, A1.address, ACCOUNTS[2].address] }),
    encodeFunctionData({ abi: ownerAbi, functionName: 'swapOwner', args: ['0x0000000000000000000000000000000000000001', A0.address, ACCOUNTS[3].address] }),
    encodeFunctionData({ abi: ownerAbi, functionName: 'addOwnerWithThreshold', args: [EXECUTOR.address, 2n] }),
    encodeFunctionData({ abi: ownerAbi, functionName: 'changeThreshold', args: [threshold] }),
  ]
}
async function ownerMultiSend(id: number, calls: Hex[]): Promise<Tx> {
  return { ...await noop(id), to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', operation: 1,
    data: packMultiSend(calls.map(data => ({ to: sb.team, value: 0n, data }))) }
}

test.skipIf(!enabled)('a cold three-chain signing link shares identical owner calls with distinct verified sources', async () => {
  const calls = ownerCalls()
  const txs = await Promise.all(SIMPLE_CHAIN_IDS.map(id => ownerMultiSend(id, calls)))
  const data = txs[0].data
  const encoded = await encodeBatch({ ...signingFixture(txs[0]), txs })
  const p = await chrome.page(), seen = await observeRequests(p), asked = await fakeSourcify(p, ownerRecord)
  const storage = () => seen.filter(r => r.method === 'eth_getStorageAt').map(r => r.url)
  const complete = "document.querySelectorAll('.change').length === 1 && document.querySelectorAll('.change .verified').length === 4 && !document.querySelector('.change .busy')"
  await p.go(app + '#' + encoded)
  await p.until(complete, 'all twelve owner calls decoded through two different routes', 8000)
  const names = ['swapOwner', 'swapOwner', 'addOwnerWithThreshold', 'changeThreshold']
  expect(await p.js("return [...document.querySelectorAll('.change .call .fn')].map(f => f.textContent)")).toEqual(names)
  expect(await p.js("return document.querySelector('.change .verified').dataset.tip")).toContain('all 3 transactions')
  expect(await p.js("return document.querySelector('h1').textContent")).toBe('4 calls on 3 Safes')
  expect(await p.js("return [...document.querySelectorAll('.transactions th')].map(th => th.textContent.trim())"))
    .toEqual(['Status', 'Network', 'Nonce', 'Signatures', 'Actions'])
  expect(await p.js("return document.querySelector('.transactions').innerText")).not.toContain('ABI verified')
  expect(await p.js(`return [
    [...document.querySelectorAll('.owner-swap')].map(el => [...el.querySelectorAll('.tap')].map(a => a.textContent)),
    document.querySelector('.owner-values:has(.threshold) .tap').textContent,
    [...document.querySelectorAll('.owner-values .threshold b')].map(el => el.textContent),
  ]`)).toEqual([[[A1.address, ACCOUNTS[2].address], [A0.address, ACCOUNTS[3].address]], EXECUTOR.address, ['2', '3']])
  for (const width of [320, 375, 390, 600, 681, 768, 920, 1024, 1280]) {
    // A permanent scrollbar takes its width from the page, so the window grows by it.
    const resize = (to: number) => p.cdp('Emulation.setDeviceMetricsOverride', { width: to, height: 800, deviceScaleFactor: 1, mobile: false })
    await resize(width)
    await resize(width + await p.js('return innerWidth - document.documentElement.clientWidth'))
    const layout = await p.js(`
      await document.fonts.ready
      const row = document.querySelector('.owner-change'), fn = row.querySelector('.fn').getBoundingClientRect()
      const [a, b] = [...row.querySelectorAll('.tap')].map(el => el.getBoundingClientRect())
      const v = row.querySelector('.verified').getBoundingClientRect()
      return { width: document.documentElement.clientWidth, overflow: document.documentElement.scrollWidth > document.body.clientWidth,
        stacked: a.bottom <= b.top, fitting: a.right <= b.left || a.bottom <= b.top,
        clear: fn.right <= a.left || fn.bottom <= a.top, mark: b.right <= v.left || v.bottom <= b.top }
    `)
    expect(layout).toEqual({ width, overflow: false, stacked: width < 768, fitting: true, clear: true, mark: true })
  }
  await p.click('Verified ABI for swapOwner, call 1')
  // Only what the row leaves out: the previous owner and the exact encoding. The new and old owners aren't said again.
  const callDetails = await p.js("return document.querySelector('.call-verification').innerText")
  for (const value of ['swapOwner(address,address,address)', 'prevOwner', A0.address]) expect(callDetails).toContain(value)
  for (const value of [A1.address, ACCOUNTS[2].address, sb.team]) expect(callDetails).not.toContain(value)
  expect(await p.js("return document.querySelector('.call-verification .argument-bytes .unknown-bytes').textContent")).toBe(calls[0])
  await p.click('Verified ABI for swapOwner, call 1')
  await p.click('Raw')
  expect(await p.js("return [...document.querySelectorAll('.raw-payload .wrap')].map(el => el.textContent)")).toEqual([data])
  await p.click('Copy calldata')
  expect(await p.copied()).toBe(data)
  await p.click('Decoded')
  expect(storage().sort()).toEqual([sb.rpc[TWO] + '/', sb.rpc[THREE] + '/'].sort())
  const expected = SIMPLE_CHAIN_IDS.flatMap(id => [`${id} ${sb.team} abi,compilation.name`, `${id} ${id === ONE ? A4.address : singleton130} abi,compilation.name`])
  expected.push(`${ONE} ${sb.team} proxyResolution`)
  expect(asked.map(askedFor).sort()).toEqual(expected.sort())
  const privateData = [encoded, data.slice(2), ...calls.map(c => c.slice(2)), ...txs.map(t => safeTxHash(t).slice(2))]
  expectPrivate(asked, privateData)
  expect(seen.some(r => privateData.some(d => r.body.toLowerCase().includes(d.toLowerCase())))).toBe(false)
  expect(seen.some(r => /sign|send|accounts/i.test(r.method))).toBe(false)
  expect(sb.service.requests).toEqual([])
  await p.click(`Details for Chain ${TWO}`)
  expect(await p.js("return document.querySelector('tr.details .origin').innerText")).toMatch(/Resolved on-chain at block \d+/)
  // The source is Sourcify's to show: one link a call, to the contract whose ABI decoded it.
  expect(await p.js("return [...document.querySelectorAll('tr.details .origin a')].map(a => [a.href, a.rel, a.ariaLabel, a.dataset.tip])"))
    .toEqual([[repoLink(TWO, singleton130), 'noopener noreferrer', 'SafeL2 on Sourcify', 'Verified source · Exact match']])
  await p.click(`Details for Chain ${ONE}`)
  await p.click(`Details for Chain ${THREE}`)
  expect(await p.js("return [...document.querySelectorAll('tr.details')].map(d => d.querySelector('.origin > :last-child .contract-ref').getAttribute('aria-description'))"))
    .toEqual([A4.address, singleton130, singleton130])
  expect(await p.js(`return [
    document.querySelectorAll('.fn').length, document.querySelectorAll('.checklist .origin').length,
    !!document.querySelector('.checklist .steps, .checklist .transaction-data, .checklist .safe-cell'),
    [...document.querySelectorAll('tr.details')].map(d => d.querySelector('.kv').innerText),
  ]`)).toEqual([4, 3, false, txs.map(tx => expect.stringContaining(safeTxHash(tx)))])
  await checkNoOverflow(p)
  const beforeJump = await here(p)
  await p.click('View raw')
  await p.until("document.activeElement.matches('.change') && document.activeElement.querySelector('.raw-payload')", 'the exact shared payload')
  await p.click('View calls')
  await p.until("document.activeElement.matches('.change') && document.activeElement.querySelectorAll('.fn').length === 4", 'the shared call list')
  expect(await here(p)).toBe(beforeJump)
  await p.click(`Read Chain ${TWO} again`)
  await p.until(complete, 'the refreshed Safe')
  expect(storage().slice(2)).toEqual([sb.rpc[TWO] + '/'])
  expect(asked).toHaveLength(expected.length)
  // On-chain approval batches offer an additional refresh for the whole batch.
  await p.go(app + '#' + await encodeBatch({ ...signingFixture(txs[0]), txs, signing: 'onchain' }))
  await p.until(complete, 'the new batch')
  const before = storage().length, abis = asked.length
  await p.click('Refresh')
  await p.until(complete, 'all refreshed Safes')
  expect(storage().slice(before).sort()).toEqual([sb.rpc[TWO] + '/', sb.rpc[THREE] + '/'].sort())
  expect(asked).toHaveLength(abis)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('one different threshold stays at the right call with its networks, exact encodings and folded warning', async () => {
  const p = await chrome.page()
  await fakeSourcify(p, ownerRecord)
  const open = async (extra = 0) => {
    const txs = await Promise.all(SIMPLE_CHAIN_IDS.map(id => {
      const calls = ownerCalls(id === THREE ? 4n : 3n)
      return ownerMultiSend(id, [...Array(extra).fill(calls[0]), ...calls])
    }))
    await p.go(app + '#' + await encodeBatch({ ...signingFixture(txs[0]), txs }))
    await p.until("document.querySelector('.difference') && document.querySelectorAll('.change').length === 1", 'one aligned list', 5000)
    return txs
  }
  const txs = await open(), link = await here(p)
  const values = `return [...document.querySelectorAll('.variant')].map(v =>
    [v.querySelector('.variant-label').textContent, v.querySelector('b').textContent])`
  const expected = [[`Chain ${ONE} + Chain ${TWO}`, '3'], [`Chain ${THREE}`, '4']]
  expect(await p.js(values)).toEqual(expected)
  expect(await p.js(`return [...document.querySelectorAll('.calls li')].map(li =>
    [li.querySelector('.fn').innerText, li.classList.contains('difference')])`)).toEqual([
    ['swapOwner', false], ['swapOwner', false], ['addOwnerWithThreshold', false], ['changeThreshold', true],
  ])
  expect(await p.js("return document.querySelector('.difference .verified').dataset.tip")).toContain('Argument values differ')
  await p.click('Verified ABI for changeThreshold, call 4')
  expect(await p.js("return [...document.querySelectorAll('.call-verification .argument-bytes .unknown-bytes')].map(el => el.textContent)"))
    .toEqual([ownerCalls(3n)[3], ownerCalls(4n)[3]])
  expect(await p.js("return !!document.querySelector('.call-verification dl')")).toBe(false) // the row has the values
  await checkNoOverflow(p)
  await p.click(`Details for Chain ${THREE}`)
  expect(await p.js("return document.querySelector('.details .kv').textContent")).toContain(safeTxHash(txs[2]))
  await p.click('View raw')
  expect(await p.js("return [...document.querySelectorAll('.raw-payload .wrap')].map(el => el.textContent)")).toEqual([txs[0].data, txs[2].data])
  expect(await p.js("return document.activeElement.querySelector('.raw-payload .wrap').textContent")).toBe(txs[2].data)
  await p.click('View calls')
  expect(await p.js(values)).toEqual(expected)
  expect(await here(p)).toBe(link)
  await open(13)
  await p.click('Show fewer')
  expect(await p.js("return document.querySelectorAll('.calls > li').length")).toBe(5)
  expect(await p.js(values)).toEqual(expected)
  await checkNoOverflow(p)
  await p.click('Call 17 differs')
  await p.until("document.activeElement.matches('.difference') && document.querySelectorAll('.calls > li').length === 17", 'the expanded difference')
  expect(await p.js(values)).toEqual(expected)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('different transfer values keep all uint256 digits and distinguish two nonces on the same network', async () => {
  const abi = parseAbi(['function transfer(address recipient, uint256 amount)'])
  const p = await chrome.page(), tx = await noop(ONE), max = (1n << 256n) - 1n
  await fakeSourcify(p, (chainId, address) => ({ body: { chainId, address, runtimeMatch: 'exact_match', abi } }))
  const txs = [max, max - 1n].map((amount, i) => ({
    ...tx, nonce: tx.nonce + i, to: EXECUTOR.address, data: encodeFunctionData({ abi, args: [A0.address, amount] }),
  }))
  await p.go(app + '#' + await encodeBatch({ ...signingFixture(txs[0]), txs }))
  await p.until("document.querySelectorAll('.difference .variant').length === 2", 'both exact transfer amounts', 5000)
  expect(await p.js(`return [...document.querySelectorAll('.variant')].map(v =>
    [v.querySelector('.variant-label').textContent, v.querySelector('b').textContent])`))
    .toEqual(txs.map((t, i) => [`Chain ${ONE} · nonce ${t.nonce}`, String(max - BigInt(i))]))
  await checkNoOverflow(p)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('identical bytes with different argument meanings or missing verification stay separate in Decoded', async () => {
  const p = await chrome.page()
  const txs = await Promise.all(SIMPLE_CHAIN_IDS.map(id => thresholdTx(id, 3n)))
  const other = parseAbi(['function changeThreshold(uint256 fee)'])
  await fakeSourcify(p, (chainId, address) => chainId === THREE ? { status: 404 } :
    { body: { chainId, address, runtimeMatch: 'exact_match', abi: chainId === ONE ? ownerAbi : other } })
  await p.go(app + '#' + await encodeBatch({ ...signingFixture(txs[0]), txs }))
  await p.until("document.querySelectorAll('.change .verified').length === 2 && document.querySelector('.change .undecoded')", 'two interpretations and an unresolved network')
  const groups = await summaries(p)
  expect(groups.map(g => g.verified)).toEqual([1, 1, 0])
  expect(groups[0].text).toContain('Different decodings')
  expect(groups[0].text).toContain(String(ONE))
  expect(groups[1].text).toContain('fee')
  expect(groups[1].text).toContain(String(TWO))
  expect(groups[2].text).toContain(String(THREE))
  expect(groups[2].text).toContain('Unknown call')
  await p.click('Raw')
  expect(await p.js("return [...document.querySelectorAll('.raw-payload .wrap')].map(el => el.textContent)")).toEqual([txs[0].data])
  expect(await p.js("return document.querySelector('.transactions tbody tr:last-child .grow-cell').innerText")).toContain('unverified')
  expect(await p.js("return document.querySelector('.change').innerText")).toContain('Unverified calls')
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a protected self-call waits for consent before resolving its proxy and rereads storage after RPC changes', async () => {
  const tx = await thresholdTx(TWO, 1n), encoded = await encodeBatch(signingFixture(tx)), access = await createAccess(encoded)
  const p = await chrome.page(), seen = await observeRequests(p), asked = await fakeSourcify(p, ownerRecord)
  const storage = () => seen.filter(r => r.method === 'eth_getStorageAt')
  await p.go(app + '#' + await sealLink(access, encoded))
  await unlock(p, access.code)
  await p.until(p.button('Decode with Sourcify'), 'the private lookup choice')
  expect([asked.length, storage().length]).toEqual([0, 0])
  await p.click('Decode with Sourcify')
  await p.until("document.querySelector('.change .verified')", 'the accepted lookup')
  expect([asked.length, storage().length]).toEqual([2, 1])
  await p.click('Settings')
  await p.type('#chain-search', String(TWO))
  await p.js("document.querySelector('.chain-toggle').click()")
  await p.type(`#rpc-${TWO}`, sb.rpc[TWO] + '?endpoint=changed')
  await p.click('Close settings')
  await p.until("document.querySelector('.change .verified')", 'the new endpoint checked')
  expect(storage()).toHaveLength(2)
  expect(storage()[1].url).toContain('endpoint=changed')
  expectPrivate(asked, [encoded, access.code, tx.data, safeTxHash(tx), 'endpoint=changed'])
  expect(seen.some(r => r.body.includes(tx.data.slice(2)) || r.body.includes(access.code))).toBe(false)
  expect(sb.service.requests).toEqual([])
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('owner calls use the common verified ABI review and group by exact calldata', async () => {
  const safe = sb.team, implementation = A4.address
  const abi = parseAbi(['function swapOwner(address prevOwner, address oldOwner, address newOwner)'])
  const first = encodeFunctionData({ abi, functionName: 'swapOwner', args: [A0.address, A1.address, EXECUTOR.address] })
  const second = encodeFunctionData({ abi, functionName: 'swapOwner', args: [A4.address, A1.address, EXECUTOR.address] })
  const tx = (chainId: number, data: Hex): Tx => ({ chainId, safe, to: safe, data, nonce: 0, operation: 0, value: '0' })
  // Two more Safes call the same target with identical bytes. One is also the first argument.
  const txs = [tx(ONE, first), { ...tx(ONE, second), nonce: 1 }, tx(TWO, first), { ...tx(ONE, first), safe: A0.address }, { ...tx(ONE, first), safe: A4.address }]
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
  // Ordinary signing links look up contracts automatically, even before connecting a wallet.
  await p.go(`${app}#${await encodeBatch(batch)}`)
  await p.until("document.querySelectorAll('.change .verified').length === 3 && document.querySelector('.change .undecoded')", 'each distinct interpretation and one unknown call')
  expect(await p.js("return document.querySelector('h1').textContent")).toBe('5 transactions on 4 Safes')
  expect(await p.js(`return !!${p.button('Connect wallet')}`)).toBe(true)
  await expectNoReviewWideLookupUi(p)
  const marks = await summaries(p), groups = marks.map(s => s.text)
  expect(groups).toHaveLength(4)
  expect(marks.map(s => s.undecoded)).toEqual([false, false, true, false])
  expect(marks.map(s => s.verified)).toEqual([1, 1, 0, 1])
  expect(groups[0]).toContain('nonce 0')
  expect(groups[1]).toContain('nonce 1')
  expect(groups[0]).toContain('prevOwner ' + A0.address)
  expect(groups[1]).toContain('prevOwner ' + A4.address)
  for (const group of groups.slice(0, 2)) {
    expect(group).toContain(A1.address)
    expect(group).toContain(EXECUTOR.address)
    expect(group).toContain(`1 call on ${safe}`)
  }
  expect(groups[2]).toContain(`Unknown call ${first.slice(0, 10)}`)
  expect(groups[2]).not.toContain('swapOwner')
  // The two external callers share the same generic ABI view, never the owner-change rendering.
  expect(groups[3]).toContain('swapOwner✓ prevOwner')
  expect(groups[3]).toContain('oldOwner')
  expect(groups[3]).toContain('newOwner')
  expect(groups.join(' ')).not.toContain('Decoding')
  expect(groups.join(' ')).not.toContain('this Safe')
  expect(await p.js("return [...document.querySelectorAll('.change')].map(g => [...g.querySelectorAll('.target-safe .tap')].map(b => b.textContent))"))
    .toEqual([[safe], [safe], [safe], [A0.address, A4.address]])
  // The proxy and its actual singleton on TWO are both missing. The implementation on ONE can't stand in.
  expect(requests.map(askedFor).sort()).toEqual([`${ONE} ${safe} abi,compilation.name`, `${ONE} ${safe} proxyResolution`, `${ONE} ${implementation} abi,compilation.name`,
    `${TWO} ${safe} abi,compilation.name`, `${TWO} ${singleton130} abi,compilation.name`].sort())
  expectPrivate(requests, [first.slice(2, 10), first.slice(10), second.slice(10), safeTxHash(txs[0]).slice(2)])
  const disclosureLabels = await p.js("return [...document.querySelectorAll('.transactions .disclose')].map(b => b.ariaLabel)")
  expect(disclosureLabels).toEqual(txs.map(t => t.chainId === TWO ? `Details for Chain ${TWO}` : `Details for Chain ${ONE} · ${t.safe} · nonce ${t.nonce}`))
  await p.js("document.querySelector('.checklist .nonce').click()")
  expect(await p.js("return !!document.querySelector('tr.details')")).toBe(false)
  await p.js("document.querySelector('button[aria-label^=\"Details for\"]').click()")
  const detail = await p.js("return document.querySelector('tr.details').innerText")
  for (const value of [safeTxHash(txs[0]), 'View calls', 'View raw', implementation.slice(0, 6), 'Sourcify ↗']) expect(detail).toContain(value)
  expect(detail).not.toContain('swapOwner')
  await p.click('View calls')
  await p.until("document.activeElement.matches('.change')", 'the corresponding call group')
  expect(await p.js("return document.activeElement.innerText")).toContain('nonce 0')
  await p.js("document.activeElement.querySelector('.verified').click()")
  const callDetails = await p.js("return document.querySelector('.call-verification').innerText")
  expect(callDetails).toContain('swapOwner(address,address,address)')
  // This row already names the previous owner, since the groups differ by it.
  for (const value of ['prevOwner', A0.address, A1.address, EXECUTOR.address]) expect(callDetails).not.toContain(value)
  // A proxy shows both addresses, but only the implementation supplied the ABI and source.
  expect(await p.js("return [...document.querySelectorAll('tr.details .origin a')].map(a => a.href)")).toEqual([repoLink(ONE, implementation)])
  expect(requests).toHaveLength(5)
  const unverified = [tx(TWO, first), { ...tx(TWO, first), safe: A4.address }]
  await p.go(`${app}#${await encodeBatch({ ...batch, txs: unverified })}`)
  await p.until("document.querySelector('.change .undecoded') && !document.querySelector('.change .busy')", 'the same unknown call from two Safes')
  await p.click('Raw')
  const warning = await p.js("return document.querySelector('.change .warn').innerText")
  for (const t of unverified) expect(warning).toContain(`Chain ${TWO} · ${t.safe} · nonce 0`)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('review uses literal Safe addresses for recipients, nested targets and grouped calls even without an ABI', async () => {
  const p = await chrome.page(), tx = await noop(ONE)
  const abi = parseAbi(['function transfer(address recipient, uint256 amount)', 'function aggregate((address target, bytes callData)[] calls)'])
  const transfer = encodeFunctionData({ abi, functionName: 'transfer', args: [tx.safe, 10n ** 18n] })
  const nested = encodeFunctionData({ abi, functionName: 'aggregate', args: [[{ target: tx.safe, callData: transfer }]] })
  await fakeSourcify(p, (chainId, address) => ({ body: { chainId, address, runtimeMatch: 'exact_match', abi } }))
  const txs = [tx, { ...tx, safe: A4.address, to: A4.address }, { ...tx, nonce: tx.nonce + 1, to: A1.address, data: nested }]
  await p.go(`${app}#${await encodeBatch({ ...signingFixture(tx), txs })}`)
  await p.until("document.querySelector('.inner-calls .verified')", 'the nested transfer')
  const targets = "return [...document.querySelectorAll('.calls-head .grow .tap')].map(a => a.textContent)"
  expect(await p.js(targets)).toEqual([tx.safe, A4.address, A1.address])
  for (const sel of ['.inner-calls .args dd .tap', '.inner-calls .on .tap']) {
    expect(await p.js(`const b = document.querySelector('${sel}'); b.click(); return [b.textContent, b.style.getPropertyValue('--address-hue')]`))
      .toEqual([tx.safe, await p.js("return document.querySelector('.call-sources .tap').style.getPropertyValue('--address-hue')")])
    expect(await p.copied()).toBe(tx.safe)
  }
  await checkNoOverflow(p)
  await p.js("document.querySelector('.inner-calls .on .tap').dispatchEvent(new PointerEvent('pointerover', {bubbles: true}))")
  expect(await p.js("return getComputedStyle(document.querySelector('.call-sources .tap')).outlineStyle")).toBe('dashed')
  await p.click('Raw')
  expect(await p.js("return !!document.querySelector('[data-matched]')")).toBe(false)
  expect(await p.js(targets)).toEqual([tx.safe, A4.address, A1.address])
  expect(await p.js("return document.querySelector('.review-calls').innerText")).toContain(nested)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('review labels a checked MultiSendCallOnly and only explains the sentinel on Safe owner operations', async () => {
  const lib = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', head = '0x0000000000000000000000000000000000000001'
  const abi = parseAbi(['function swapOwner(address prevOwner, address oldOwner, address newOwner)',
    'function removeOwner(address prevOwner, address owner, uint256 _threshold)', 'function transfer(address prevOwner, uint256 amount)'])
  const swap = encodeFunctionData({ abi, functionName: 'swapOwner', args: [head, A0.address, A4.address] })
  const remove = encodeFunctionData({ abi, functionName: 'removeOwner', args: [head, A0.address, 1n] })
  const transfer = encodeFunctionData({ abi, functionName: 'transfer', args: [head, 100n] })
  const calls = [swap, remove, transfer, swap].map((data, i) => ({ to: i === 3 ? EXECUTOR.address : sb.team, data, value: 0n }))
  const tx: Tx = { ...await noop(ONE), operation: 1, to: lib, data: packMultiSend(calls) }
  const p = await chrome.page()
  await fakeSourcify(p, (chainId, address) => ({ body: { chainId: String(chainId), address, runtimeMatch: 'exact_match', abi } }))
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const send = window.fetch
    window.wrongRuntime = true
    window.fetch = async (url, init) => {
      if (window.wrongRuntime && init?.body) {
        const { id, method, params } = JSON.parse(init.body)
        if (method === 'eth_getCode' && params[0].toLowerCase() === '${lib.toLowerCase()}')
          return Response.json({ jsonrpc: '2.0', id, result: '0x60' })
      }
      return send(url, init)
    }` })
  await p.go(`${app}#${await encodeBatch(signingFixture(tx))}`)
  const delegate = "document.querySelector('.delegate')?.innerText"
  await p.until("document.querySelectorAll('.calls .verified').length === 4 && document.querySelector('.checklist .bad')", 'a mismatched runtime')
  expect(await p.js(`return ${delegate}`)).not.toContain('MultiSendCallOnly')
  await p.js('window.wrongRuntime = false')
  await refreshRow(p, ONE)
  await p.until(`${delegate}?.includes('MultiSendCallOnly')`, 'the freshly checked runtime label')
  expect(await p.js(`return ${delegate}`)).toContain(lib)
  expect(await p.js("return [...document.querySelectorAll('.calls li')].map(li => !!li.querySelector('.owner-change'))"))
    .toEqual([true, true, false, false])
  for (const [i, fn] of ['swapOwner', 'removeOwner', 'transfer', 'swapOwner'].entries()) {
    await p.click(`Verified ABI for ${fn}, call ${i + 1}`)
    expect(await p.js(`const el = document.querySelector('.call-verification')
      return [el.querySelector('.previous-owner .tap')?.textContent, el.querySelector('.owner-start')?.textContent].map(t => t ?? '')`))
      .toEqual(i < 2 ? [head, 'Start of owner list'] : ['', '']) // the other calls' rows have every argument
    await p.click(`Verified ABI for ${fn}, call ${i + 1}`)
  }
  await p.click('Transaction details')
  expect(await p.js(`return [
    document.querySelectorAll('.owner-start').length, document.querySelectorAll('.fn').length,
    !!document.querySelector('#transaction-fields .steps'),
    document.querySelector('#transaction-fields .kv').innerText.includes('MultiSendCallOnly'),
    !!document.querySelector('#transaction-fields .view-raw'),
  ]`)).toEqual([0, 4, false, true, true])
  expect(await p.js("return document.querySelector('#transaction-fields').innerText")).not.toContain(tx.data)
  await p.click('Copy data')
  expect(await p.copied()).toBe(tx.data)
  await p.click('View raw')
  await p.until("document.activeElement.querySelector('.raw-payload')", 'the transaction payload')
  expect(await p.js("return document.activeElement.innerText")).toContain(tx.data)
  await checkNoOverflow(p)
  await p.click('View calls')
  await p.js('window.wrongRuntime = true')
  await refreshRow(p, ONE)
  await p.until(`!!document.querySelector('.checklist .bad') && !!document.querySelector('.delegate') && !!document.querySelector('#transaction-fields .kv')`, 'the failed recheck')
  expect(await p.js(`return ${delegate}`)).not.toContain('MultiSendCallOnly')
  expect(await p.js("return document.querySelector('#transaction-fields .kv').innerText")).not.toContain('MultiSendCallOnly')
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('one on-chain transaction keeps its nonce passive and lines up address arguments and targets on phones', async () => {
  const abi = parseAbi(['function setController(address _controller)'])
  const data = encodeFunctionData({ abi, functionName: 'setController', args: [A0.address] })
  const tx: Tx = { ...await noop(ONE), operation: 1, to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D',
    data: packMultiSend([A1, A4].map(a => ({ to: a.address, data, value: 0n }))) }
  const p = await chrome.page()
  await fakeSourcify(p, (chainId, address) => ({ body: { chainId, address, runtimeMatch: 'exact_match', abi } }))
  await p.go(`${app}#${await encodeBatch({ ...signingFixture(tx), signing: 'onchain' })}`)
  await p.until("document.querySelectorAll('.calls .verified').length === 2", 'two verified calls')
  await p.js("document.querySelector('.checklist .nonce').click()")
  expect(await p.js("return !!document.querySelector('.checklist .details, #transaction-fields')")).toBe(false)
  for (const width of [320, 390, 680]) {
    await p.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
    await p.until("document.querySelectorAll('.calls .args').length === 2", 'mobile arguments')
    const aligned = await p.js(`
      await document.fonts.ready
      const box = (el, sel) => el.querySelector(sel).getBoundingClientRect()
      return [...document.querySelectorAll('.calls .call')].every(el =>
        Math.abs(box(el, '.args .tap').left - box(el, '.on .tap').left) < 1 &&
        box(el, '.verified').bottom <= box(el, '.args').top + 1) &&
        [...document.querySelectorAll('.review-calls .seg')].every(b => {
          const r = document.createRange(); r.selectNodeContents(b); return r.getClientRects().length === 1
        })
    `)
    expect({ width, aligned }).toEqual({ width, aligned: true })
    if (width === 390) {
      await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
      const at = await p.js(`const el = document.querySelector('.args .tap')
        el.scrollIntoView({block: 'center', behavior: 'instant'})
        const r = el.getBoundingClientRect()
        return {x: r.left + r.width / 2, y: r.top + r.height / 2}`)
      await p.cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
      await p.cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      expect(await p.copied()).toBe(A0.address)
      expect(await p.js(`return [...document.querySelectorAll('.args .tap')].map(el =>
        [el.classList.contains('ok'), getComputedStyle(el).outlineStyle === 'dashed'])`)).toEqual([[true, false], [false, true]])
      expect(await p.js("return getComputedStyle(document.querySelector('.args .tap.ok'), '::after').content")).toContain('Copied!')
      await p.until("!document.querySelector('.tap.ok, [data-matched]')", 'touch copy and its matching outlines to clear', 4000)
      expect(await p.js("return getComputedStyle(document.querySelector('.args .tap'), '::after').content")).toBe('none')
      await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
    }
  }
  await p.click('Transaction details')
  expect(await p.js("return document.querySelector('#transaction-fields').innerText")).toContain('Approved by')
  for (const label of ['gas token', 'refund receiver']) {
    const address = await p.js(`const b = document.querySelector('#transaction-fields [aria-label="Copy ${label} address"]')
      b.click(); return b.previousElementSibling.textContent`)
    expect(address).toBe('0x' + '0'.repeat(40))
    expect(await p.copied()).toBe(address)
  }
  await checkNoOverflow(p)
  expect(await p.js("return document.querySelectorAll('.fn').length")).toBe(2)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('address colors and dashed hover follow exact matches without reflow in both themes', async () => {
  const abi = parseAbi(['function register(address asset, address fallbackAsset)'])
  const a = getAddress('0xaaaa00000000000000000000000000000000bbbb')
  const b = getAddress('0xaaaa00000000000000010000000000000000bbbb')
  const zero = '0x0000000000000000000000000000000000000000'
  const calls = [a, b].map(to => ({ to, value: 0n, data: encodeFunctionData({ abi, args: [b, zero] }) }))
  const tx: Tx = { ...await noop(ONE), operation: 1, to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', data: packMultiSend(calls) }
  const p = await chrome.page()
  await p.cdp('Emulation.setDeviceMetricsOverride', { width: 1120, height: 1500, deviceScaleFactor: 1, mobile: false })
  await fakeSourcify(p, (chainId, address) => ({ body: { chainId, address, runtimeMatch: 'exact_match', abi } }))
  await p.go(app + '#' + await encodeBatch(signingFixture(tx)))
  await p.until("document.querySelectorAll('.calls .verified').length === 2", 'two decoded calls')
  await p.click('Transaction details')
  const point = (sel: string) => p.js(`await document.fonts.ready
    const r = document.querySelector('${sel}').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }`)
  const layout = () => p.js(`return [...document.querySelectorAll('.calls .tap, .calls li')].map(el => el.getBoundingClientRect().toJSON())`)
  const outlined = () => p.js(`return [...document.querySelectorAll('.review-calls .tap, .kv .mono.wrap')]
    .filter(el => getComputedStyle(el).outlineStyle === 'dashed').map(el => el.textContent)`)
  const leaveAddress = () => p.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
  for (const theme of ['light', 'dark']) {
    await p.cdp('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' },
    ] })
    await p.until(`document.documentElement.dataset.theme === '${theme}'`, theme)
    const { targets, args, neutral, text, delegate } = await p.js(`
      const color = el => getComputedStyle(el).color
      const colors = sel => [...document.querySelectorAll(sel)].map(color)
      const detail = [...document.querySelectorAll('#transaction-fields .mono.wrap')].find(el => el.textContent === '${tx.to}')
      return { targets: colors('.calls .on .tap'), args: colors('.args dd:first-of-type .tap'),
        neutral: colors('.args dd:last-of-type .tap'), text: color(document.body),
        delegate: [color(document.querySelector('.delegate .tap')), color(detail)] }
    `)
    expect(new Set([...targets, text]).size).toBe(3)
    expect(args).toEqual([targets[1], targets[1]])
    expect(neutral).toEqual([text, text])
    expect(delegate[0]).toBe(delegate[1])
    expect(delegate[0]).not.toBe(text)
    // Both targets have the same prefix and suffix. Only the second matches the two arguments.
    const at = await point('.args dd .tap'), before = await layout()
    await p.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at })
    expect(await outlined()).toEqual([b, b, b])
    expect(await p.js("return [getComputedStyle(document.querySelector('.args dd .tap:hover')).color, !!document.querySelector('.tip.on')]"))
      .toEqual([targets[1], false])
    expect(await layout()).toEqual(before)
    await p.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await point('.delegate .tap') })
    expect(await outlined()).toEqual([tx.to, tx.to])
    await leaveAddress()
    expect(await outlined()).toEqual([])
  }
  // Tab from the Safe copy icon to the destination. The focused icon keeps its own solid ring.
  await p.js("document.querySelector('#transaction-fields .copy').focus()")
  await p.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  await p.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  expect(await p.js("return document.activeElement.matches('#transaction-fields .copy:focus-visible')")).toBe(true)
  expect(await outlined()).toEqual([tx.to, tx.to])
  await p.js("document.activeElement.blur()")
  expect(await outlined()).toEqual([])
  await p.click('Copy ' + a)
  expect(await p.copied()).toBe(a)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('address copy confirms the clicked value in place only after success, including repeat clicks and keyboard use', async () => {
  const p = await chrome.page(), tx = await ownerMultiSend(ONE, ownerCalls())
  await fakeSourcify(p, ownerRecord)
  await p.go(app + '#' + await encodeBatch(signingFixture(tx)))
  const button = "document.querySelector('.owner-swap .tap')"
  await p.until(button, 'a verified swap')
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  const at = await p.js(`
    await document.fonts.ready
    const el = ${button}
    el.scrollIntoView({ block: 'center' })
    const r = el.getBoundingClientRect()
    window.writes = []
    navigator.clipboard.writeText = text => new Promise((resolve, reject) => window.writes.push({ text, resolve, reject }))
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }`)
  const layout = () => p.js("return [...document.querySelectorAll('.calls .tap, .calls li')].map(el => el.getBoundingClientRect().toJSON())")
  const feedback = () => p.js(`return [...document.querySelectorAll('.review-calls .tap')].flatMap(el => {
    const after = getComputedStyle(el, '::after')
    return after.content.includes('Copied!') ? [[el.textContent, after.animationName, after.position, after.pointerEvents]] : []
  })`)
  const click = async () => {
    for (const type of ['mousePressed', 'mouseReleased']) await p.cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
  }
  await p.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at })
  expect(await p.js(`return getComputedStyle(${button}).cursor`)).toBe('pointer')
  const before = await layout()
  await click()
  expect(await p.js("return window.writes[0].text")).toBe(A1.address)
  expect(await feedback()).toEqual([])
  await p.js("window.writes[0].resolve()")
  await p.until(`${button}.classList.contains('ok')`, 'the completed clipboard write')
  const animated = [[A1.address, 'copy-confirm', 'absolute', 'none']]
  expect(await feedback()).toEqual(animated)
  expect(await layout()).toEqual(before)
  // A late success for the second click cannot mask a rejection from the third.
  await click()
  await click()
  expect(await feedback()).toEqual([])
  await p.js("window.writes[2].reject(new DOMException('blocked')); window.writes[1].resolve()")
  await p.until(`${button}.classList.contains('failed')`, 'the rejected write')
  expect(await feedback()).toEqual([])
  expect(await p.js("return [document.querySelector('.copy-status').textContent, document.querySelector('.tip.on').innerText]"))
    .toEqual(["Couldn't copy", "Couldn't copy"])
  expect(await layout()).toEqual(before)
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await p.js(`${button}.focus()`)
  for (const type of ['keyDown', 'keyUp']) await p.cdp('Input.dispatchKeyEvent', {
    type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : undefined,
  })
  expect(await p.js("return window.writes[3].text")).toBe(A1.address)
  await p.js("window.writes[3].resolve()")
  await p.until(`${button}.classList.contains('ok')`, 'the keyboard copy')
  expect(await feedback()).toEqual([[A1.address, 'none', 'absolute', 'none']])
  expect(await p.js(`return [document.activeElement === ${button}, document.querySelector('.copy-status').textContent, !!document.querySelector('.tip.on')]`))
    .toEqual([true, 'Copied!', false])
  expect(await layout()).toEqual(before)
  await p.until(`!${button}.classList.contains('ok')`, 'the confirmation to clear', 10000)
  expect(await feedback()).toEqual([])
  expect(await layout()).toEqual(before)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('access-code links use cached ABIs before consent and evict the oldest entries after opt-in', async () => {
  const p = await chrome.page(), abi = parseAbi(['function run(uint256 amount)'])
  const data = encodeFunctionData({ abi, functionName: 'run', args: [10n] })
  const txs = [ONE, TWO, THREE].map((chainId): Tx => ({ chainId, safe: sb.team, to: A4.address, data, nonce: 0, operation: 0, value: '0' }))
  const key = (id: number) => id + ':' + A4.address.toLowerCase()
  await p.go(app)
  await p.js(`await new Promise((resolve, reject) => {
    const req = indexedDB.open('safesync-verified', 1)
    req.onupgradeneeded = () => {
      const st = req.result.createObjectStore('abi')
      for (let i = 0; i < 299; i++) st.put({ r: { at: i }, size: 16 }, 'old' + i)
      const r = { chainId: ${ONE}, address: '${A4.address}', name: 'Cached', match: 'exact_match', at: Date.now(), fns: ${JSON.stringify(abi)} }
      st.put({ r, size: JSON.stringify(r).length }, '${key(ONE)}')
    }
    req.onsuccess = () => { req.result.close(); resolve() }
    req.onerror = () => reject(req.error)
  })`)
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.scans = 0
    const cursor = IDBObjectStore.prototype.openCursor
    IDBObjectStore.prototype.openCursor = function (...args) {
      if (this.name === 'abi') window.scans++
      return cursor.apply(this, args)
    }` })
  const asked = await fakeSourcify(p, (chainId, address) => ({ body: { chainId, address, abi, runtimeMatch: 'exact_match' } }))
  const encoded = await encodeBatch({ title: 'Cache', created: Date.now(), labels: {}, src: null, signing: 'link', txs })
  const access = await createAccess(encoded), url = app + '#' + await sealLink(access, encoded)
  await p.go(url)
  await unlock(p, access.code)
  await p.until("document.querySelector('.calls .verified') && document.querySelector('.review-calls').innerText.includes('Not decoded')", 'a local ABI and two cache misses')
  expect(await p.text()).not.toContain('Unknown call')
  expect(asked).toEqual([])
  await p.click('Decode with Sourcify')
  // All three chains group into one call once their interpretations agree.
  const decoded = "document.querySelectorAll('.calls').length === 1 && document.querySelector('.calls .verified')"
  await p.until(decoded, 'the cached and new ABIs')
  expectPrivate(asked, [access.code, encoded, data])
  expect(asked.map(a => a.url.pathname.split('/')[4]).sort()).toEqual([String(TWO), String(THREE)].sort())
  expect(await p.js('return window.scans')).toBe(1)
  const keys = await p.js(`
    const ask = req => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error) })
    const db = await ask(indexedDB.open('safesync-verified'))
    const tx = db.transaction(['abi', 'sizes'])
    const keys = await Promise.all(['abi', 'sizes'].map(name => ask(tx.objectStore(name).getAllKeys())))
    db.close()
    return keys`)
  expect(keys[0]).toEqual(keys[1])
  expect(keys[0]).toEqual([...txs.map(t => key(t.chainId)), ...Array.from({ length: 297 }, (_, i) => 'old' + (i + 2))].sort())
  await p.go(url)
  await unlock(p, access.code)
  await p.until(decoded, 'all persisted ABIs decoded locally')
  expect(await p.js(`return !!${p.button('Decode with Sourcify')}`)).toBe(false)
  expect(asked).toHaveLength(2)
  expect(await p.js('return window.scans')).toBe(0)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a tab queued behind a blocked ABI cache upgrade still decodes every call', async () => {
  const old = await chrome.page(), signer = await chrome.page(old.context)
  await old.go(app)
  // A previous release still holds v1. Only the first v2 request gets a blocked event.
  await old.js(`await new Promise((resolve, reject) => {
    const one = indexedDB.open('safesync-verified', 1)
    one.onupgradeneeded = () => one.result.createObjectStore('abi')
    one.onerror = () => reject(one.error)
    one.onsuccess = () => {
      window.legacy = one.result
      const two = indexedDB.open('safesync-verified', 2)
      two.onblocked = () => resolve()
      two.onupgradeneeded = () => two.result.createObjectStore('sizes', { keyPath: 'k' })
      two.onsuccess = () => two.result.close()
    }
  })`)
  const abi = parseAbi(['function run(uint256 amount)'])
  const calls = Array.from({ length: 8 }, (_, i) => ({
    to: getAddress('0x' + (10 + i).toString(16).padStart(40, '0')), value: 0n,
    data: encodeFunctionData({ abi, functionName: 'run', args: [BigInt(i)] }),
  }))
  const tx: Tx = { ...await noop(ONE), to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', operation: 1, data: packMultiSend(calls) }
  const encoded = await encodeBatch(signingFixture(tx))
  const asked = await fakeSourcify(signer, (chainId, address) => ({ body: { chainId, address, abi, runtimeMatch: 'exact_match' } }))
  try {
    // A timeout must never grant permission to make a request. Keep this tab waiting on consent
    // while an ordinary signing tab goes through the very same blocked database queue.
    const protectedTab = await chrome.page(old.context), access = await createAccess(encoded)
    const privateRequests = await fakeSourcify(protectedTab, () => ({ status: 404 }))
    await protectedTab.go(app + '#' + await sealLink(access, encoded))
    await unlock(protectedTab, access.code)
    await signer.go(app + '#' + encoded)
    await signer.until("document.querySelectorAll('.calls .verified').length === 8", 'all eight calls with a blocked upgrade', 3000)
    expect(asked).toHaveLength(8)
    expect(await signer.js("return !!document.querySelector('.calls .busy, .calls .undecoded')")).toBe(false)
    expect(privateRequests).toEqual([])
    expect(await protectedTab.js(`return !!${protectedTab.button('Decode with Sourcify')}`)).toBe(true)
    await leave(protectedTab)
  } finally {
    await old.js('window.legacy.close()')
    await leave(old)
    await leave(signer)
  }
}, 15_000)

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
  expect(await p.js(`return !!${p.button('Decode with Sourcify')}`)).toBe(false)
  expect(pending.map(s => (s.text.match(/Decoding…/g) ?? []).length)).toEqual([1, 0, 6])
  expect(pending.map(s => (s.text.match(/Decoding delegatecall…/g) ?? []).length)).toEqual([0, 1, 0])
  expect(pending.map(s => [s.alarm, s.retry, s.verified])).toEqual([[false, 0, 0], [false, 0, 0], [false, 0, 0]])
  expect(pending.map(s => s.text).join(' ')).not.toMatch(/Unknown|isn't decoded|couldn't/)
  await expectNoReviewWideLookupUi(p)
  expect(await p.js(`return !!${p.button('Connect wallet')}`)).toBe(true)
  // Eight contracts, but Sourcify is asked about four at once: the rest wait their turn.
  expect(asked).toHaveLength(4)
  const targetColors = () => p.js(`return [...document.querySelectorAll('.change :is(.calls-head, .delegate, .on) .tap')]
    .map(el => [el.textContent, el.style.getPropertyValue('--address-hue')])`)
  const before = await targetColors()
  expect(before.length).toBeGreaterThanOrEqual(8)

  release()
  await p.until(`document.querySelectorAll('.change .verified').length === 7 && document.querySelector('.change .undecoded') && !/Decoding/.test(document.querySelector('.review-calls').innerText)`, 'every call decoded or unknown')
  expect(await targetColors()).toEqual(before)
  const done = await summaries(p)
  expect(done.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 1], [true, 0, 0], [false, 0, 6]])
  // One call: its contract above it. Six calls on six contracts: numbered, each with its contract beneath it.
  const call = (to: Address, limit: number | bigint) => `configureReserve✓ reserve ${to} limit ${limit}`
  expect(done[0].text).toContain(`1 call on ${VAULT}`)
  expect(done[0].text).toContain(call(VAULT, 11n))
  expect(done[1].text).toContain(`1 call on ${UNKNOWN}`)
  expect(done[1].text).toContain('Unknown delegatecall 0x12345678')
  expect(done[2].text).toContain('6 calls')
  for (const [i, to] of MANY.entries()) expect(done[2].text).toContain(`${i + 1} ${call(to, i)} on ${to}`)
  await expectNoReviewWideLookupUi(p)
  // Each contract once, however often the review drew itself while waiting.
  expect(asked.map(askedFor).sort()).toEqual(all)
  expectPrivate(asked, [sb.team.slice(2), sig.slice(2, 42), fragment.slice(0, 40), fragment.slice(-40), safeTxHash(txs[0]).slice(2), configure(VAULT, 11n).slice(10)])

  // The same batch for on-chain approvals, in a fresh browser: looked up by itself too, still without the Safe service.
  const q = await chrome.page(), seen = await fakeSourcify(q, answer)
  await q.go(`${app}#${await encodeBatch({ ...batch, signing: 'onchain' })}`)
  await q.until(`document.querySelectorAll('.change .verified').length === 7 && document.querySelector('.change .undecoded') && !/Decoding/.test(document.querySelector('.review-calls').innerText)`, 'the on-chain batch decoded')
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
  const p = await chrome.page()
  const asked = await fakeSourcify(p, (chainId, address, fields) => {
    const a = address.toLowerCase()
    if (a === OFFLINE.toLowerCase() && offline) return undefined
    if (fields === 'proxyResolution') return { body: record(chainId, address, { proxyResolution: a === PROXY.toLowerCase() ? { isProxy: true, proxyType: 'EIP1967Proxy', implementations: [{ address: IMPL, name: 'ReserveV2' }] } : { isProxy: false, proxyType: null, implementations: [] } }) }
    if (a === UNVERIFIED.toLowerCase()) return { status: 404, body: { match: null, runtimeMatch: null, chainId: String(chainId), address } }
    if (a === PROXY.toLowerCase()) return { body: record(chainId, address, { abi: parseAbi(['function upgradeTo(address)']), compilation: { name: 'ReserveProxy' }, runtimeMatch: 'match' }) }
    return { body: record(chainId, address, { abi: a === IMPL.toLowerCase() ? implAbi : vaultAbi, compilation: { name: a === IMPL.toLowerCase() ? 'ReserveV2' : 'ReserveVault' } }) }
  })
  const link = `${app}#${await encodeBatch({ title: 'Reserves', created: Date.now(), txs, labels: {}, src: null, signing: 'link' })}`
  const callText = async () => (await p.js(`return document.querySelector('.review-calls').innerText`)).replace(/\s+/g, ' ') as string
  // A one-click batch, without a wallet.
  await p.go(link)
  const settled = `document.querySelectorAll('.change').length === 4 && document.querySelectorAll('.change .verified').length === 4 && document.querySelector('.change .undecoded')
    && [...document.querySelectorAll('.change button')].some(b => b.textContent.trim() === 'Retry lookup') && !/Decoding/.test(document.querySelector('.review-calls').innerText)`
  await p.until(settled, 'the verified calls, one unknown and one lookup failed')
  expect(await p.js(`return !!${p.button('Connect wallet')}`)).toBe(true)
  const text = await callText()
  // Only the disconnected request gets one automatic retry. The unverified contract stays unresolved.
  const offlineRequest = `8453 ${OFFLINE} abi,compilation.name`
  expect(asked.map(askedFor).sort()).toEqual([`1 ${VAULT} abi,compilation.name`, `10 ${IMPL} abi,compilation.name`, `10 ${PROXY} abi,compilation.name`, `10 ${PROXY} proxyResolution`, `42161 ${UNVERIFIED} abi,compilation.name`, offlineRequest, offlineRequest].sort())
  expectPrivate(asked, [SAFE.slice(2), configure(372819n).slice(10, 40), safeTxHash(txs[0]).slice(2), link.split('#')[1].slice(0, 40)])
  // The exact values by name: the same contract's two calls, an array of tuples, a proxy's call by its one implementation.
  expect(text).toContain('configureReserve✓ reserve')
  expect(text.replace(/,/g, '')).toContain('limit 372819')
  expect(text.replace(/,/g, '')).toContain('limit 372821')
  expect(text).toContain(`setRoutes✓ routes [(target ${PROXY}, weight 3), (target ${SAFE}, weight 9223372036854775808)] tag 0x`)
  expect(text).toContain(`rebalance✓ amounts [1, ${big}] to ${SAFE}`)
  expect(text).toContain(`1 call on ${PROXY}`)
  // A contract Sourcify doesn't have stays unknown, marked on its own summary with its target and bytes. One it
  // couldn't be asked about offers one Retry lookup, on that summary; nothing is said review-wide.
  const UNVERIFIED_AT = 'Unknown call 0x12345678abcd'
  let marks = await summaries(p)
  expect(marks.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 3], [false, 0, 1], [true, 0, 0], [false, 1, 0]])
  expect(marks[2].text).toContain(UNVERIFIED_AT)
  expect(marks[2].text).toContain(`1 call on ${UNVERIFIED}`)
  expect(marks[3].text).toContain(OFFLINE)
  expect(marks[3].text).not.toContain('configureReserve')
  await expectNoReviewWideLookupUi(p)
  expect(await p.js(`return !!${p.button('Try again')}`)).toBe(false)

  // A Safe's details keep the evidence and link to the exact calls and bytes.
  const details = async (chain: string) => {
    await p.js(`document.querySelector('button[aria-label="Details for ${chain}"]').click()`)
    await p.until(`document.querySelector('tr.details .kv')`, 'the details')
    return (await p.js(`return [...document.querySelectorAll('tr.details')].map(d => d.innerText).join('\\n')`)).replace(/\s+/g, ' ') as string
  }
  let kv = await details('Base')
  expect(kv).toContain('Sourcify: Unreachable')
  expect(kv).not.toContain(configure(5n))
  await p.click('View raw')
  await p.until("document.activeElement.querySelector('.raw-payload')", 'the failed call in Raw')
  expect(await p.js('return document.activeElement.innerText')).toContain(configure(5n))
  await p.click('View calls')
  await p.js(`document.querySelector('button[aria-label="Details for Base"]').click()`)

  offline = false
  await p.js(`[...document.querySelectorAll('.change button')].find(b => b.textContent.trim() === 'Retry lookup').click()`)
  await p.until(`document.querySelectorAll('.change .verified').length === 5 && ![...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Retry lookup')`, 'the call decoded on a second try')
  // A check's tooltip says whose verified ABI decoded the call; how Sourcify matched it is in the details only.
  expect(await p.js(`return [...document.querySelectorAll('.change .verified')].map(e => e.dataset.tip).filter(t => !t.startsWith('Verified ABI · ') || /match/.test(t))`)).toEqual([])
  marks = await summaries(p)
  expect(marks.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 3], [false, 0, 1], [true, 0, 0], [false, 0, 1]])
  expect(marks[3].text).toContain(`1 call on ${OFFLINE}`)
  expect(marks[3].text).toContain(`configureReserve✓ reserve ${VAULT} limit 5`)
  // Asked again once for the contract that failed, nothing else.
  expect(asked.filter(a => askedFor(a) === offlineRequest)).toHaveLength(3)
  expect(asked).toHaveLength(8)

  kv = await details('OP Mainnet')
  await p.click('Verified ABI for rebalance, call 1')
  expect(await p.js("return document.querySelector('.call-verification').innerText.replace(/\\s+/g, ' ')")).toBe(`rebalance(uint256[],address) Selector ${rebalance.slice(0, 10)} · ${(rebalance.length - 2) / 2} bytes`)
  expect(kv).toContain(`Proxy ReserveProxy ${short(PROXY)}`)
  expect(await p.js(`return [...document.querySelectorAll('tr.details .origin [data-tip*=atch]')].map(e => e.dataset.tip)`)).toEqual(['Sourcify · Match (metadata differs)', 'Verified source · Exact match'])
  expect(kv).toMatch(/Resolved \d\d:\d\d UTC/)
  expect(kv).toContain(`Implementation ReserveV2 ${short(IMPL)} Sourcify ↗`)
  await p.js(`document.querySelector('tr.details .contract-ref[aria-description="${IMPL}"]').click()`)
  expect(await p.copied()).toBe(IMPL)
  kv = await details('Arbitrum One')
  expect(kv).toContain('Not verified on Sourcify for this chain')
  kv = await details('Ethereum Mainnet')
  expect(kv).toContain('ReserveVault Sourcify ↗')

  // Opened again here: every verified ABI comes from this browser's cache, not Sourcify. Only what may have changed is
  // asked again, once: which implementation the proxy resolves to, and the contract Sourcify didn't have.
  await p.until(`new Promise(r => { const q = indexedDB.open('safesync-verified'); q.onsuccess = () => { const c = q.result.transaction('abi').objectStore('abi').count(); c.onsuccess = () => r(c.result >= 4) } })`, 'the cache written')
  const before = asked.length
  await p.go(link)
  await p.until(`document.querySelectorAll('.change .verified').length === 5 && document.querySelector('.change .undecoded') && !/Decoding/.test(document.querySelector('.review-calls').innerText)`, 'the cached calls')
  const again = asked.slice(before).map(askedFor)
  expect(again.filter(w => ![`10 ${PROXY} proxyResolution`, `42161 ${UNVERIFIED} abi,compilation.name`].includes(w))).toEqual([])
  expect(new Set(again).size).toBe(again.length)
  marks = await summaries(p)
  expect(marks.map(s => [s.undecoded, s.retry, s.verified])).toEqual([[false, 0, 3], [false, 0, 1], [true, 0, 0], [false, 0, 1]])
  expect(marks[2].text).toContain(UNVERIFIED_AT)
  expect(sb.service.requests).toEqual([])

  // A Safe service batch looks its calls up by itself, once per contract.
  const q = await chrome.page(), seen = await fakeSourcify(q, (chainId, address) => ({ body: record(chainId, address, { abi: vaultAbi, compilation: { name: 'ReserveVault' } }) }))
  const ordinary = (await noop(ONE, VAULT))
  await q.go(`${app}#${await encodeBatch({ title: 'Reserve', created: Date.now(), txs: [{ ...ordinary, data: configure(9n) }], labels: {}, src: null })}`)
  await q.until(`document.querySelector('.change .verified')`, 'the call looked up')
  expect(seen.map(askedFor)).toEqual([`${ONE} ${VAULT} abi,compilation.name`])
  expect(await q.js("return !!document.querySelector('.checklist table')")).toBe(false)
  await q.click('Transaction details')
  await q.until("document.querySelector('.transaction-details .refresh:not(:disabled)')", 'the ordinary batch finished reading the Safe service')
  expect(await q.js("return !!document.querySelector('#transaction-fields .kv') && !document.querySelector('.steps')")).toBe(true)
  await leave(q) // it reads the Safe service, as an ordinary batch does: the tests after this one count none
}, 90_000)

test.skipIf(!enabled)("composing: private ABI lookup waits for permission, each contract asked once, the Safe service only when chosen", async () => {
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
  await p.confirmRpc('Simulate')
  // The private draft asks before looking up contracts. No wallet or Safe service is needed.
  const decoded = (mode: string) => p.until(`document.querySelector('.review-method b')?.textContent.trim() === ${JSON.stringify(mode)} && !document.querySelector('.signing .seg') && /3 ready to/.test(document.body.innerText)
    && document.querySelectorAll('.change').length === 1 && document.querySelectorAll('.change .verified').length === 1 && !/Decoding/.test(document.querySelector('.review-calls').innerText)`, `the call decoded, the same on every Safe (${mode})`)
  const changeMethod = async (mode: string) => {
    await p.click('← Back')
    await p.until(`document.querySelector(${JSON.stringify(field)})?.value === ${JSON.stringify(source)}`, 'the same draft on Action')
    await p.click(mode)
    await p.click('Review 3 Safes')
    await p.confirmRpc('Simulate')
    await decoded(mode)
  }
  await p.until(p.button('Decode with Sourcify'), 'the private lookup choice')
  expect(asked).toEqual([])
  await p.click('Decode with Sourcify')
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
  // Proposers have a fixed collection method. The original draft keeps its own selection.
  expect(await p.js(`return [document.querySelector('.fixed-method').textContent.trim(), !!document.querySelector('.signing')]`))
    .toEqual(['Safe API', false])
  expect(await p.js(`return document.querySelector('.fixed-method .info').dataset.tip`)).toContain('without sending a transaction')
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
  expect(await p.js("return document.querySelector('.signing .on').textContent.trim()")).toBe('Private via URL')
  // Opened where the draft is for other Safes (here, none), the link's Safes become the draft: Safe shows those.
  await p.go(app + '#private/fixture')
  await p.js("localStorage.removeItem('safesync:draft')")
  await p.go(proposerPage)
  await p.until(onProposers, 'the link opened with no draft')
  await p.js("document.querySelector('.stages .stage').click()")
  await p.until(`document.querySelector('.stage[aria-current=step]')?.textContent.includes('Safe') && ${p.button('Continue with 2 Safes')}`, 'Safe, with the link’s 2 Safes')
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")).toEqual({ signing: 'link' })
  expect(await p.js("return document.querySelector('[data-address=\"0\"]').value")).toBe(sb.team)
  await p.click('Continue with 2 Safes')
  expect(await p.js("return document.querySelector('.signing .on').textContent.trim()")).toBe('Safe API')
  await leave(p)
}, 60_000)

test.skipIf(!enabled)('a late source lookup cannot clear the review of a different action', async () => {
  const p = await chrome.page(), hash = '0x' + 'ef'.repeat(32)
  // Start without discovery so its private draft cannot overwrite the service fixture while we seed it.
  await p.go(app + '#private/fixture')
  const source = `https://app.safe.global/transactions/tx?safe=eth:${sb.team}&id=multisig_${sb.team}_${hash}`
  await p.js(`const draft = window.__SANDBOX__.draft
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
  await p.confirmRpc('Simulate')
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
  await p.confirmRpc('Simulate')
  await p.until(`/3 need attention/.test(document.body.innerText)`, 'all simulations failed')
  await p.js(`document.querySelector('button[aria-label^="Details for"]').click()`)
  await p.until(p.button('Decode with Sourcify'), 'the private lookup choice for a failed draft')
  expect(asked).toEqual([])
  await p.click('Decode with Sourcify')
  await p.until(`document.querySelector('tr.details')?.innerText.includes('Retry lookup')`, 'the expanded call tried its lookup')
  expect(asked).toHaveLength(2)
  offline = false
  await p.click('Retry lookup')
  await p.until(`document.querySelector('tr.details .fn')?.textContent === 'approveHash'`, 'the failed draft decoded')
  expect(asked).toHaveLength(3)
  expect(await p.js(`return !!document.querySelector('main .change')`)).toBe(false)
  await leave(p)
}, 45_000)

/** A transaction that does nothing but take the Safe's nonce: `to` tells two of them apart. */
const noop = async (chainId: number, to: Address = sb.team): Promise<Tx> => ({ chainId, safe: sb.team, nonce: (await readSafe(chainId, sb.team)).nonce, to, value: '0', data: '0x', operation: 0 })
const addLinks = async (p: Page, text: string, says: string) => {
  await pasteIntoBatch(p, text)
  await p.until(`document.querySelector('.merge-note')?.innerText.includes(${JSON.stringify(says)})`, `"${says}"`)
}
/** Copy signed link copies what the address bar holds. */
async function copyLinkOf(p: Page) {
  const button = `document.querySelector('.share-action:enabled:is([aria-label="Copy signed link"], [aria-label="Copy link with signatures"])')`
  await p.until(button, 'a copyable link')
  await p.js(`${button}.click()`)
  const copied = await p.copied()
  expect(copied).toBe(await here(p))
  return copied
}

test.skipIf(!enabled)('equal participants: each address bar holds every signature known there, any page merges any link, tabs share theirs, and devices converge on one link', async () => {
  // On the second chain the Safe is 2-of-4 (A0, A1 and the two added); on the third, 3-of-3 (A0, A1, A4).
  const link = `${app}#${await encodeBatch({ title: '', created: Date.now(), txs: [await noop(TWO), await noop(THREE)], labels: {}, src: null, signing: 'link' })}`
  const sign = async (p: Page, a: Account, n: number) => {
    await connect(p, a)
    const before = await here(p)
    const action = n === 2 ? 'Sign 2' : 'Sign 1 of 2'
    await p.until(p.button(action), 'the eligible signing scope')
    expect(await p.js("return !!document.querySelector('.batch-meta, .status-jump, .transactions-jump')")).toBe(false)
    if (n === 1) expect(await p.js("return document.querySelector('.transactions .grow-cell').innerText")).toContain('Not an owner')
    await p.click(action)
    await p.confirmRpc('Sign')
    await p.until(`document.querySelector('.flow-stages li:nth-child(2).done') && location.href !== ${JSON.stringify(before)}`, 'signed, in the address bar')
    expect(await p.js("return !!document.querySelector('.batch-meta, .status-jump, .transactions-jump')")).toBe(false)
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
  expect(await signerCounts(alice)).toBe('2 signers')

  // A slow chain must not delay carrying its proof or signing the healthy chain.
  const slow = await chrome.page()
  const delayed = await holdRpc(slow, sb.rpc[THREE])
  try {
    await slow.go(aliceLink)
    await counts(slow, ['1/2', 'owner check pending'])
    expect(await signerCounts(slow)).toBe('1 signer')
    expect(await slow.text()).toContain('Owner check pending · 1 signature')
    await connect(slow, A1)
    expect(await slow.js(`const row = document.querySelector('.transactions tbody tr:last-child')
      return [row.querySelector('.chain-name').textContent.trim(), row.querySelector('.grow-cell').innerText.trim()]`))
      .toEqual([`Chain ${THREE}`, 'owner check pending'])
    expect(await slow.js("return !!document.querySelector('.batch-meta, .status-jump, .transactions-jump')")).toBe(false)
    await slow.click('Sign 1 of 2')
    expect(await slow.js("return [...document.querySelectorAll('dialog bdi')].map(el => el.textContent)")).toEqual([new URL(sb.rpc[TWO]).host])
    await slow.confirmRpc('Sign')
    await slow.until('location.href !== ' + JSON.stringify(aliceLink), 'the new signature in the address bar', 5000)
    await slow.js(`document.querySelectorAll('button').forEach(b => { if (b.textContent.trim() === 'Pause') b.click() })`)
    const combined = await copyLinkOf(slow)
    await delayed.release()
    await counts(slow, ['2/2', '1/3'])
    expect(await signerCounts(slow)).toBe('2 signers')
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
  // Until its Safes are read, a link holding signatures could be fully signed or not: only Connect so far, and no Sign.
  const clean = await chrome.page()
  const reading = await holdRpc(clean, sb.rpc[THREE])
  await clean.go(all)
  await clean.until(`/Reading 1 of 2 Safes/.test(document.body.innerText)`, 'one Safe still being read')
  expect(await clean.js(`return [[...document.querySelectorAll('.step-label')].map(s => s.textContent), [...document.querySelectorAll('button')].some(b => b.textContent.trim().startsWith('Sign'))]`)).toEqual([['Connect'], false])
  await reading.release()
  // Every Safe at its threshold: each keeps its count, and the card's steps are Connect and Execute, the link a tool beside them.
  await counts(clean, ['2/2', '3/3'])
  expect(await signerCounts(clean)).toBe('3 signers')
  expect(await here(clean)).toBe(all)
  const steps = `[...document.querySelectorAll('.card.sticky .flow-stages li')].map(s => s.querySelector('.step-n').textContent + ' ' + s.className.split(' ').pop() + ' ' + s.querySelector('.step-label').textContent.trim())`
  const acts = `[...document.querySelectorAll('.card.sticky .flow-buttons button')].map(b => (b.textContent.trim() || b.getAttribute('aria-label')) + (b.disabled ? ' (off)' : '') + (b.classList.contains('glint') ? ' (lit)' : ''))`
  expect(await clean.js(`return ${steps}`)).toEqual(['1 now Connect', '2 todo Execute'])
  expect(await clean.js(`return ${acts}`)).toEqual(['Connect (lit)'])
  // Connected, by any account: Execute stands for both Safes, each on its own network; each row keeps its own too.
  await connect(clean, EXECUTOR)
  await clean.until(`${clean.button('Execute 2')}`, 'Execute 2')
  expect(await clean.js(`return ${steps}`)).toEqual(['✓ done Connected', '2 now Execute'])
  expect(await clean.js(`return ${acts}`)).toEqual(['Execute 2 (lit)'])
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
  await clean.confirmRpc('Execute')
  await clean.until(`document.querySelector('.card.sticky .executed')?.innerText.trim() === 'Executed all 2'`, 'both executed')
  const finished = `return [document.querySelectorAll('.workflow button, .share-action, .signed-head .tool').length, [...document.querySelectorAll('table.list .tx-link')].map(e => e.dataset.tx)]`
  const [buttons, sent] = await clean.js(finished) as [number, Hex[]]
  expect(buttons).toBe(0)
  expect(sent).toHaveLength(2)
  expect(await clean.js("return [...document.querySelectorAll('table.list .tx-link .mono')].map(e => e.textContent)")).toEqual(sent.map(tx => short(tx)))
  await clean.js("document.querySelector('table.list [aria-label=\"Copy transaction hash\"]').click()")
  expect(await clean.copied()).toBe(sent[0])
  expect(await clean.js("return !!document.querySelector('tr.details')")).toBe(false)
  await checkNoOverflow(clean)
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
  const batch: Batch = { title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' }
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
    document.querySelector('.share-action').click()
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
    expect(await p.js(`return document.activeElement === document.querySelector('${field}') && document.querySelector('button[aria-label="Cancel"]').getAttribute('aria-expanded')`)).toBe('true')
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
    await p.click('2 of 2 signed')
    expect(await p.js("return document.querySelectorAll('.signers .signer').length")).toBe(2)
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
    await p.click('Cancel')
    await p.until(`!document.querySelector('${field}')`, 'the field closed')
    // No button to read the Safes again: each row has its own, and coming back to the tab after a while reads them all.
    expect(await p.js(`return [...document.querySelectorAll('.workflow button[aria-label]')].map(b => b.getAttribute('aria-label'))`)).toEqual(['Connect wallet'])
    // Its one Safe now has both signatures: executing is the step, and its row has no Execute of its own.
    expect(await p.js(`return [[...document.querySelectorAll('.card.sticky .step-label')].map(e => e.textContent), document.querySelectorAll('.checklist button.exec').length]`)).toEqual([['Connect', 'Execute'], 0])
    expect(await p.js(`return [...document.querySelectorAll('.signed-head button')].map(b => b.innerText || b.ariaLabel)`)).toEqual(['2 of 2 signed', 'Add signatures', 'Transaction details'])
    await p.click('Batch details')
    expect(await p.js("return [...document.querySelectorAll('#batch-verification button:not(.fingerprint)')].map(b => b.innerText)")).toEqual(['Copy signatures only', 'Publish to Safe API'])
    await p.click('Batch details')
    expect(await p.text()).not.toContain('Copy signatures only')
    // Both signers head the Safes, with no wallet connected to mark either as the reader's own.
    expect(await p.js(`return [...document.querySelectorAll('.signers .signer')].map(e => e.className + ' ' + e.querySelector('.tap').dataset.tip.toLowerCase())`)).toEqual([A0.address, A1.address].map(a => `signer ${a.toLowerCase()}`).sort())
    // The manual clipboard fallback stays alongside its own explanation and can be dismissed.
    await p.js("navigator.clipboard.writeText = async () => { throw new Error('Clipboard denied') }")
    await p.click('Copy link with signatures')
    await p.until("document.querySelector('textarea[aria-label=\"Text to copy\"]')", 'the manual clipboard fallback')
    expect(await p.js("return document.querySelector('textarea[aria-label=\"Text to copy\"]').value")).toBe(await here(p))
    expect(await p.js("const t = document.activeElement; return t.selectionStart === 0 && t.selectionEnd === t.value.length")).toBe(true)
    await p.js("document.querySelector('[aria-label=\"Dismiss manual copy\"]').click()")
    expect(await p.js("return !!document.querySelector('textarea[aria-label=\"Text to copy\"]')")).toBe(false)
  } finally { await p.cdp('Fetch.disable') }
}, 60_000)

/** A file dragged onto the page and dropped, as the browser reports it. */
const dropFile = (p: Page, name: string, text: string, over = false) => p.js(`const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)}, { type: 'text/plain' }))
  for (const type of ${JSON.stringify(over ? ['dragenter', 'dragover'] : ['dragenter', 'dragover', 'drop'])}) window.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }))`)

// Keep what Save as file writes for the test to read, in place of a download.
const captureFile = (p: Page) => p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `URL.createObjectURL = blob => { blob.text().then(t => { window.__saved = t }); return 'about:blank#saved' }
  HTMLAnchorElement.prototype.click = function () { window.__savedAs = this.download }` })

test.skipIf(!enabled)('a batch too long to paste travels as a file: saved with signatures, opened by dropping it, and its signatures added by dropping it on the same batch', async () => {
  // Calldata no link can shorten: random bytes, sent to an account. Far more than one chat message, or this address bar, holds.
  const data = `0x${Array.from(crypto.getRandomValues(new Uint8Array(60_000)), b => b.toString(16).padStart(2, '0')).join('')}` as Hex
  const batch: Batch = { title: '', created: Date.now(), txs: [{ ...(await noop(TWO, A0.address)), data }], labels: {}, src: null, signing: 'link' }
  const url = `${app}#${await encodeBatch(batch)}`
  expect(url.length).toBeGreaterThan(65_536)
  const fresh = async (noSignatureStorage = false) => {
    const p = await chrome.page()
    await fakeSourcify(p, () => ({ status: 404 }))
    await captureFile(p)
    if (noSignatureStorage) await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: NO_SIG_STORE + `
      for (const key of ['replaceState', 'pushState']) {
        const original = history[key].bind(history)
        history[key] = (...args) => { if (String(args[2]).length > 65536) throw new Error('URL too long'); return original(...args) }
      }` })
    await p.go(app)
    return p
  }
  const opened = (p: Page, count: string) => p.until(`document.querySelector('.fingerprint')?.textContent === ${JSON.stringify(batchId(batch))} && document.querySelector('.signature-counts')?.innerText === ${JSON.stringify(count.replace('/', ' of ') + ' signed')}`, `the batch with ${count} signatures`)
  const saved = async (p: Page): Promise<{ name: string; text: string }> => {
    await p.until('window.__saved && window.__savedAs', 'a saved file')
    return p.js('const f = { name: window.__savedAs, text: window.__saved }; window.__saved = window.__savedAs = undefined; return f')
  }

  // Dropped on the page: the file Safe Sync saves, or the link in any text file. The Safe page has no file picker.
  const signer = await fresh(true)
  expect(await signer.js(`return document.querySelectorAll('input[type=file]').length`)).toBe(0)
  await dropFile(signer, 'by-hand.txt', `Please sign:\n${url}\n`)
  await opened(signer, '0/2')
  await signer.until("document.querySelector('.unknown-bytes')", 'the full call data')
  expect(await signer.js(`
    const bytes = document.querySelector('.unknown-bytes')
    bytes.focus()
    return bytes.scrollHeight > bytes.clientHeight && bytes.tabIndex === 0 && document.activeElement === bytes
  `)).toBe(true)
  expect(await here(signer)).toBe(app) // too long for this address bar, still saved in full
  expect(await signer.js(`return !!document.querySelector('button[aria-label="Copy link"]')`)).toBe(false)
  await connect(signer, A0)
  await signer.click('Sign transaction')
  await signer.confirmRpc('Sign')
  await signer.until(`document.querySelector('.flow-stages li:nth-child(2).done .step-label')?.innerText === 'Signed'`, 'signed')
  expect(await signer.text()).toContain('Storage unavailable')
  await signer.js(`document.querySelector('button[aria-label="Settings"]').click()`)
  await signer.js(`document.querySelector('button[aria-label="Close settings"]').click()`)
  await opened(signer, '1/2')
  expect(await signer.js(`return document.querySelector('button[aria-label="Save signed file"]').dataset.tip`)).toContain('4,096')
  await signer.click('Save signed file')
  const signedFile = await saved(signer)
  const full = signedFile.text.split('\n')[1]
  expect(full.startsWith(`${url}.`)).toBe(true)
  expect(signedFile).toEqual({ name: `safe-sync-${batchId(batch)}.txt`, text: fileText(full) })
  expect(await signer.js("return document.querySelector('.share-action').innerText")).toBe('Signed file saved')
  await signer.click('Batch details')
  await signer.click('Copy signature only')
  const raw = await signer.copied()
  expect(raw).toMatch(/^0x[0-9a-f]{130}$/i)
  expect(await signer.js("return document.querySelector('#batch-verification .copy-confirm').textContent")).toBe('Copied!')
  expect(await signer.js("return document.querySelector('.share-status').innerText")).toBe('Signature data copied')
  expect(await signer.js("return !!document.querySelector('.verify-toggle[aria-expanded=true]')")).toBe(true)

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
  await opened(stale, '1/2')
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

test.skipIf(!enabled)('an old link passes on the same batch in short form and its calls can be imported in Build transaction', async () => {
  // One call repeated on three Safes, as an earlier version linked it: compressed JSON holding the whole draft, with the
  // Transaction Builder file it came from.
  const data = encodeFunctionData({ abi: parseAbi(['function getThreshold() view returns (uint256)']) }) // on the Safe itself: it changes nothing
  const txs = await Promise.all([ONE, TWO, THREE].map(async chainId => ({ ...(await noop(chainId)), data })))
  const batch: Batch = { title: '', created: Date.now(), txs, labels: {}, src: null, signing: 'link' }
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

  // Reuse is a deliberate builder action. The same calls, targets and nonces reproduce the same transaction hashes.
  const editor = await chrome.page()
  await fakeSourcify(editor, () => ({ status: 404 }))
  await editor.go(app)
  await editor.click('Continue with 3 Safes')
  await editor.click('Build transaction')
  const field = 'textarea[aria-label="Transaction to copy"]'
  for (const url of [old, brief]) {
    await editor.type(field, url)
    await editor.until(`/1 call from Safe Sync/.test(document.body.innerText) && document.querySelector('.signing .seg.on')?.textContent.trim() === 'Private via URL'`, 'the calls imported')
    expect(await editor.js("return JSON.parse(document.querySelector('.payload textarea').value).meta")).toEqual({ name: '', createdFromSafeAddress: sb.team })
  }
  await editor.click('Review 3 Safes')
  await editor.confirmRpc('Simulate')
  await editor.until(`/3 ready to sign/.test(document.body.innerText) && !document.querySelector('main .spin')`, 'the review again')
  await editor.click('Copy signing link')
  const oneClick = await editor.copied()
  expect(oneClick).not.toContain('#private/')
  expect(await editor.text()).not.toContain('Copy access code')
  const again = await decodeBatch(oneClick.split('#')[1])
  expect(again.txs).toEqual(batch.txs)
  expect(batchId(again)).toBe(batchId(batch))
  expect(again.src).toBeNull()
  await editor.js("document.querySelector('.share-review a').click()")
  await editor.until("document.querySelector('.batch .fingerprint') && document.querySelector('.count')", 'the signing page opened from Review')
  expect(await editor.js(`return !!${editor.button('Edit')}`)).toBe(false)
  await editor.js('history.back()')
  await editor.until("document.querySelector('.review-card .share-review a')", 'the original review via Back')
  expect(await editor.js("return document.querySelector('.share-review a').href")).toBe(oneClick)
  await editor.click('← Back')
  await editor.until("document.querySelector('.payload textarea')", 'the original draft')
  expect(await editor.js("return JSON.parse(document.querySelector('.payload textarea').value).transactions")).toEqual(JSON.parse(source).transactions)
  expect(sb.service.requests).toEqual([])
}, 120_000)

test.skipIf(!enabled)('safeCreate2 shows a copyable prediction outside the signed arguments and leaves Raw intact', async () => {
  const abi = parseAbi(['function safeCreate2(bytes32 salt, bytes initializationCode)'])
  const data = encodeFunctionData({ abi, args: [`0x${'00'.repeat(32)}`, '0xdeadbeef'] })
  const tx = { ...await noop(ONE, '0x0000000000FFe8B47B3e2130213B802212439497'), data }
  const p = await chrome.page(), predicted = '0x33F6ea037415f7aD69E7c94fE55C4BF631A0f4eD'
  const asked = await fakeSourcify(p, (chainId, address) => ({ body: { chainId, address, runtimeMatch: 'exact_match', abi } }))
  await p.go(app + '#' + await encodeBatch({ title: '', txs: [tx], created: Date.now(), src: null, labels: {}, signing: 'link' }))
  await p.until("document.querySelector('.calls .verified')", 'decoded factory call')
  expect(await p.js("return document.querySelector('.calls').innerText")).toContain('Predicted address')
  expect(await p.js("return document.querySelectorAll('.calls .args dt').length")).toBe(2)
  await p.click('Copy ' + predicted)
  expect(await p.copied()).toBe(predicted)
  await checkNoOverflow(p)
  await p.click('Raw')
  expect(await p.js("return document.querySelector('.calls').innerText.trim()")).toBe(data)
  expectPrivate(asked, [data, predicted])
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('a predicted address lines up with the factory on phones and keeps its color in a later call', async () => {
  const abi = parseAbi(['function safeCreate2(bytes32 salt, bytes initializationCode)', 'function register(address asset)'])
  const predicted = '0x33F6ea037415f7aD69E7c94fE55C4BF631A0f4eD'
  const tx: Tx = { ...await noop(ONE), operation: 1, to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D',
    data: packMultiSend([
      { to: '0x0000000000FFe8B47B3e2130213B802212439497', value: 0n,
        data: encodeFunctionData({ abi, functionName: 'safeCreate2', args: [`0x${'00'.repeat(32)}`, '0xdeadbeef'] }) },
      { to: A4.address, value: 0n, data: encodeFunctionData({ abi, functionName: 'register', args: [predicted] }) },
    ]) }
  const p = await chrome.page()
  const asked = await fakeSourcify(p, (chainId, address) => ({ body: { chainId, address, runtimeMatch: 'exact_match', abi } }))
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await p.go(app + '#' + await encodeBatch(signingFixture(tx)))
  await p.until("document.querySelectorAll('.calls .verified').length === 2", 'deployment and use')
  for (const width of [320, 390, 520, 680]) {
    await p.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
    const result = await p.js(`
      await document.fonts.ready
      const [output, input] = document.querySelectorAll('.calls [aria-label="Copy ${predicted}"]')
      const factory = document.querySelector('.calls .on .tap')
      const label = document.querySelector('.calls .prediction .muted')
      const rect = el => el.getBoundingClientRect()
      return { aligned: Math.abs(rect(output).left - rect(factory).left) < 1 && rect(output).bottom <= rect(factory).top + 1,
        labelFits: rect(label).height <= 2 * parseFloat(getComputedStyle(label).lineHeight) + 1,
        sameColor: getComputedStyle(output).color === getComputedStyle(input).color }
    `)
    expect({ width, ...result }).toEqual({ width, aligned: true, labelFits: true, sameColor: true })
  }
  expectPrivate(asked, [tx.data, predicted])
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('nested review opens in order, folds to a warning count, and preserves opaque bytes and the original calldata', async () => {
  const abi = parseAbi(['function multicall(bytes[] data)', 'function setController(address controller)', 'function safeCreate2(bytes32 salt, bytes initializationCode)'])
  const wrap = (data: Hex[]) => encodeFunctionData({ abi, functionName: 'multicall', args: [data] })
  const controller = encodeFunctionData({ abi, functionName: 'setController', args: [A0.address] })
  const code = `0x${'ab'.repeat(3527)}` as Hex
  const create = encodeFunctionData({ abi, functionName: 'safeCreate2', args: [`0x${'77'.repeat(32)}`, code] })
  const unknown = '0xdeadbeef00010203'
  const data = wrap([wrap([controller, unknown]), create])
  const tx = { ...await noop(ONE, A4.address), data }
  const page = await chrome.page()
  const asked = await fakeSourcify(page, (chainId, address, fields) => ({ body: { chainId, address, runtimeMatch: 'exact_match',
    ...(fields === 'proxyResolution' ? { proxyResolution: { isProxy: false } } : { abi, compilation: { name: 'Example' } }) } }))
  await page.go(app + '#' + await encodeBatch({ title: '', txs: [tx], created: Date.now(), src: null, labels: {}, signing: 'link' }))
  await page.until("document.querySelector('.inner-calls .undecoded') && document.querySelector('.bytes-toggle')", 'the decoded tree with one unknown', 6000)
  const fold = "document.querySelector('.call-toggle')"
  const calls = "document.querySelector('.calls')"
  const content = () => page.js(`return ${calls}.innerText`)
  expect(await page.js(`return [...${calls}.querySelectorAll('.fn')].map(e => e.textContent)`)).toEqual(['multicall', 'multicall', 'setController', 'safeCreate2'])
  expect(await page.js(`return [...${calls}.querySelectorAll('.call-toggle')].map(b => b.ariaExpanded)`)).toEqual(['true', 'true'])
  const text = await content()
  for (const part of [A0.address, 'Unknown call', unknown, '3,527 bytes']) expect(text).toContain(part)
  expect(text).not.toContain(code)
  expect(await page.js(`return ${calls}.querySelectorAll('.verified').length`)).toBe(4)
  expect(await page.js(`return ${fold}.querySelector('.warn').getClientRects().length`)).toBe(0)
  await page.js(`${fold}.click()`)
  expect(await page.js(`return [${fold}.ariaExpanded, ${fold}.ariaLabel, ${fold}.querySelector('.warn').innerText, !!${fold}.querySelector('.warn svg'), ${calls}.querySelector('.verified').getClientRects().length]`))
    .toEqual(['false', 'multicall, 2 calls, 1 unknown', '1', true, 0])
  expect((await content()).replace(/\s+/g, '')).toBe('multicall1')
  await page.js(`${fold}.click(); document.querySelector('.argument-bytes .copy').click()`)
  expect(await page.copied()).toBe(code)
  await page.click('3,527 bytes')
  expect(await content()).toContain(code)
  for (const width of [320, 390, 680, 1280]) {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
    const layout = await page.js(`
      await document.fonts.ready
      const rows = [...document.querySelectorAll('.calls > li > .call > .inner-calls > li')]
      const left = rows.map(li => li.querySelector('.fn').getBoundingClientRect().left)
      return { overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth, aligned: left.length === 2 && left[0] === left[1] }
    `)
    expect({ width, ...layout }).toEqual({ width, overflow: false, aligned: true })
  }
  await page.click('3,527 bytes')
  expect(await content()).not.toContain(code)
  await page.click('Raw')
  expect((await content()).trim()).toBe(data)
  await page.click('Copy calldata')
  expect(await page.copied()).toBe(data)
  await page.click('Decoded')
  await page.click('Transaction details')
  expect(await page.js("return document.querySelectorAll('.review-calls .fn').length")).toBe(4)
  expect(await page.js("return !!document.querySelector('#transaction-fields .view-raw')")).toBe(true)
  expect(await page.js("return !!document.querySelector('.steps, .origin')")).toBe(false)
  // Each check belongs to a single call, even through two wrappers at the same address.
  for (const [name, bytes] of [['multicall, call 1', data], ['multicall, call 1.1', wrap([controller, unknown])],
    ['safeCreate2, call 1.2', create], ['setController, call 1.1.1', controller]]) {
    await page.click('Verified ABI for ' + name)
    expect(await page.js("return document.querySelectorAll('.calls .origin').length")).toBe(1)
    expect(await page.js("return document.querySelector('.call-verification').innerText")).toContain(bytes.slice(0, 10))
    await page.js("document.querySelector('.call-verification .copy').click()")
    expect(await page.copied()).toBe(bytes)
  }
  expect(asked.map(askedFor)).toEqual([`${ONE} ${A4.address} abi,compilation.name`, `${ONE} ${A4.address} proxyResolution`])
  expect(await page.js("return document.querySelector('.abi-signature').textContent")).toBe('setController(address)')
  expect(await page.js("return document.querySelector('.call-verification .origin a').href")).toBe(repoLink(ONE, A4.address))
  await checkNoOverflow(page)
  await page.click('Verified ABI for setController, call 1.1.1')
  expect(await page.js("return !!document.querySelector('.call-verification')")).toBe(false)
  expect(asked).toHaveLength(2)
  expectPrivate(asked, [data, controller, unknown, code])
  await leave(page)
}, 45_000)

test.skipIf(!enabled)('nested lookups honor private consent, retry the child target and split groups by child ABI', async () => {
  const abi = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls)'])
  const token = parseAbi(['function setController(address controller)'])
  const child = encodeFunctionData({ abi: token, functionName: 'setController', args: [A0.address] })
  const data = encodeFunctionData({ abi, functionName: 'aggregate3', args: [[{ target: A1.address, allowFailure: true, callData: child }]] })
  const txs = await Promise.all([ONE, TWO].map(async id => ({ ...await noop(id, A4.address), data })))
  const p = await chrome.page()
  let offline = true
  const asked = await fakeSourcify(p, (chainId, address) => {
    if (address === A1.address && chainId === TWO) return { status: 404 }
    if (address === A1.address && offline) return
    return { body: { chainId, address, runtimeMatch: 'exact_match', abi: address === A4.address ? abi : token } }
  })
  const batch: Batch = { title: '', txs, created: Date.now(), src: null, labels: {}, signing: 'link' }
  // Prime only the wrappers in this browser, so the private review needs consent solely for their children.
  const empty = encodeFunctionData({ abi, functionName: 'aggregate3', args: [[]] })
  await p.go(app + '#' + await encodeBatch({ ...batch, txs: txs.map(tx => ({ ...tx, data: empty })) }))
  await p.until("document.querySelector('.calls .verified') && !document.querySelector('.calls .busy') && document.querySelectorAll('.change').length === 1", 'cached wrapper ABIs')
  const encoded = await encodeBatch(batch), access = await createAccess(encoded)
  await p.go(app + '#' + await sealLink(access, encoded))
  await unlock(p, access.code)
  await p.until(`${p.button('Decode with Sourcify')} && document.querySelector('.inner-calls')?.innerText.includes('Not decoded')`, 'the nested consent choice')
  expect(asked.map(askedFor).sort()).toEqual([ONE, TWO].map(id => `${id} ${A4.address} abi,compilation.name`).sort())
  await p.click('Decode with Sourcify')
  await p.until(`${p.button('Retry lookup')} && document.querySelector('.inner-calls .undecoded')`, 'a retry and an unverified child')
  offline = false
  await p.click('Retry lookup')
  await p.until("document.querySelector('.inner-calls .verified') && !document.querySelector('.calls .busy')", 'retried child')
  const groups = await summaries(p)
  expect(groups.map(g => [g.verified, g.undecoded])).toEqual([[2, false], [1, true]])
  expect(groups[0].text).toContain('setController')
  expect(groups[1].text).toContain(child)
  for (const g of groups) {
    expect(g.text).toContain(A1.address)
    expect(g.text).toContain('allowFailure true')
  }
  expect(await p.js(`
    const toggle = document.querySelector('.call-toggle')
    toggle.click()
    return [toggle.innerText.trim(), !!toggle.querySelector('.warn'), toggle.closest('.call-line').querySelector('.verified').getClientRects().length]
  `)).toEqual(['aggregate3', false, 1])
  expect(asked.slice(2).map(askedFor).sort()).toEqual([ONE, TWO, ONE, ONE].map(id => `${id} ${A1.address} abi,compilation.name`).sort())
  expectPrivate(asked, [access.code, data, child, encoded])
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('a signing link puts all expanded calls before transactions with focus-safe jumps and full bytes on request', async () => {
  const VAULT = getAddress(`0x${'c0de'.repeat(10)}`), configure = (limit: bigint) => encodeFunctionData({ abi: parseAbi(['function configureReserve(address reserve, uint256 limit)']), args: [VAULT, limit] })
  const calls = Array.from({ length: 12 }, (_, i) => ({ to: VAULT, value: 0n, data: configure(BigInt(i)) }))
  const tx: Tx = { ...(await noop(ONE)), to: '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', data: packMultiSend(calls), operation: 1 }
  const p = await chrome.page()
  await fakeSourcify(p, (chainId, address) => address.toLowerCase() !== VAULT.toLowerCase() ? { status: 404 } : ({ body: { chainId: String(chainId), address, match: 'exact_match', runtimeMatch: 'exact_match', abi: parseAbi(['function configureReserve(address reserve, uint256 limit)']), compilation: { name: 'ReserveVault' } } }))
  await p.go(`${app}#${await encodeBatch({ title: 'Reserves', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })}`)
  const rows = `[...document.querySelectorAll('.calls > li')].map(li => li.innerText.replace(/\\s+/g, ' '))`
  await p.until(`document.querySelectorAll('.calls .verified').length === 12`, 'all twelve calls, decoded')
  expect(await p.js("return document.querySelector('h1').textContent")).toBe('12 calls')
  const url = await here(p)
  // Keep the workflow in reach even when the decoded transaction is many screens tall.
  for (const width of [320, 375, 390, 600, 601, 680, 681, 1280]) {
    await p.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
    const ordered = await p.js(`
      await document.fonts.ready
      const panels = ['.batch', '.review-calls', '.checklist'].map(s => document.querySelector('main > ' + s))
      return panels.every((el, i) => el && (!i || (panels[i - 1].nextElementSibling === el &&
        panels[i - 1].getBoundingClientRect().bottom <= el.getBoundingClientRect().top))) &&
        panels[0].getBoundingClientRect().bottom <= innerHeight && document.documentElement.scrollWidth === document.documentElement.clientWidth
    `)
    expect({ width, ordered }).toEqual({ width, ordered: true })
    const aligned = await p.js(`
      const args = [...document.querySelectorAll('.calls .args')]
      return args.length === 12 && args.every(dl => {
        const [k1,v1,k2,v2] = [...dl.children].map(el => el.getBoundingClientRect())
        const range = document.createRange()
        const address = dl.querySelector('dd .tap')
        range.selectNodeContents(address)
        // A wbr has its own zero-width rectangle in Blink. Measure the actual glyphs.
        const text = [...range.getClientRects()].filter(r => r.width > 0)
        return k1.left === k2.left && v1.left === v2.left && k2.top >= v1.bottom - 1 &&
          address.textContent === '${VAULT}' && text.length > 0 && text.every(r => r.width > 60) &&
          (innerWidth <= 600 ? k1.bottom <= address.getBoundingClientRect().top + 1 : k1.right < v1.left)
      })`)
    expect({ width, aligned }).toEqual({ width, aligned: true })
  }
  await p.js("document.querySelector('.checklist .disclose').focus()")
  await p.until("document.activeElement.matches('.checklist .disclose') && document.activeElement.getBoundingClientRect().bottom <= innerHeight", 'visible transaction details after the long review')
  await p.click('Transaction details')
  await p.click('View calls')
  await p.until("document.activeElement.matches('.change') && document.activeElement.getBoundingClientRect().top < innerHeight && document.activeElement.getBoundingClientRect().top >= document.querySelector('.sticky').getBoundingClientRect().bottom", 'the correct call list above the sticky action', 2500)
  expect(await here(p)).toBe(url)
  expect(await p.js(`
    const raw = document.querySelector('.review-calls .seg:last-child')
    raw.focus({ preventScroll: true }); raw.scrollIntoView({ block: 'start' })
    return raw.getBoundingClientRect().top >= document.querySelector('.sticky').getBoundingClientRect().bottom
  `)).toBe(true)
  // The contract every call is made on is said once, above them; each line is its number and its call.
  expect(await p.js(`return document.querySelector('.calls-head .grow').innerText.replace(/\\s+/g, ' ')`)).toBe(`To ${VAULT}`)
  expect(await p.js(`return ${rows}`)).toEqual(calls.map((_, i) => `${i + 1} configureReserve✓ reserve ${VAULT} limit ${i}`))
  const more = `document.querySelector('.more-calls')`
  expect(await p.js(`return [${more}.innerText.trim(), ${more}.getAttribute('aria-expanded'), !!${more}.querySelector('svg')]`)).toEqual(['Show fewer', 'true', true])
  await p.until(`document.querySelectorAll('.calls > li').length === 12 && document.querySelectorAll('.calls .verified').length === 12`, 'every call')
  // Raw is the signed MultiSend envelope with every byte of the wrapper.
  await p.click('Raw')
  expect(await p.js("return document.querySelector('.raw-payload .wrap').textContent")).toBe(tx.data)
  await p.click('Decoded')
  await p.click('Show fewer')
  await p.until(`document.querySelectorAll('.calls > li').length === 5`, 'the list folded again')
  await p.click('Show 7 more calls')
  await p.until(`document.querySelectorAll('.calls > li').length === 12`, 'all twelve calls again')
  // Full targets and arguments need no address tooltip, even after the copy feedback clears.
  expect(await p.js(`
    const target = document.querySelector('.calls-head .tap'), arg = document.querySelector('.calls .tap')
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    const hover = !!document.querySelector('.tip.on')
    arg.focus({ preventScroll: true })
    return [hover, !!document.querySelector('.tip.on'), arg.ariaLabel]
  `)).toEqual([false, false, `Copy ${VAULT}`])
  await p.js(`document.querySelector('.calls .tap').click()`)
  expect(await p.copied()).toBe(VAULT)
  expect(await p.js("return [document.querySelector('.copy-status').textContent, !!document.querySelector('.tip.on'), document.querySelector('.calls .tap.ok').textContent]")).toEqual(['Copied!', false, VAULT])
  await p.until("!document.querySelector('.calls .tap.ok')", 'copy feedback to clear')
  expect(await p.js("return !!document.querySelector('.review-calls .tap[data-tip], .tip.on')")).toBe(false)
  const extra = { ...tx, data: packMultiSend([...calls, { to: A4.address, value: 0n, data: '0xcafefe00' }]) }
  await p.go(`${app}#${await encodeBatch({ title: '', created: Date.now(), txs: [extra], labels: {}, src: null, signing: 'link' })}`)
  await p.until("document.querySelector('.calls .undecoded') && document.querySelectorAll('.calls .verified').length === 12", 'one unresolved call at the end')
  await p.click('Show fewer')
  expect(await p.js("return document.querySelector('.change .warn').textContent")).toBe('1 unverified in hidden calls')
  await p.click('Show 8 more calls')
  expect(await p.js("return document.querySelector('.calls .undecoded').closest('li').textContent")).toContain('0xcafefe00')
}, 60_000)

/** Watch the sandbox's own requests. Its local test wallet signs via eth_signTypedData_v4 on the local chain. */
async function observeRequests(p: Page) {
  const out: { url: string; body: string; method: string; params: any[] }[] = []
  p.on('Network.requestWillBeSent', ({ type, request }) => {
    if (!['Fetch', 'XHR', 'Ping'].includes(type)) return
    let rpc
    try { rpc = JSON.parse(request.postData) } catch {}
    out.push({ url: request.url, body: request.postData ?? '', method: rpc?.method, params: rpc?.params ?? [] })
  })
  await p.cdp('Network.enable', { maxPostDataSize: 1024 * 1024 })
  return out
}
const signingFixture = (tx: Tx): Batch => ({ title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })
const ownerProof = async (tx: Tx, a: Account) => {
  const data = JSON.parse(walletTypedData(tx)); delete data.types.EIP712Domain
  return { i: 0, owner: a.address, sig: normalizeSig(await a.signTypedData(data)) }
}
const checkNoOverflow = async (p: Page, widths = [320, 390, 720, 1260]) => {
  for (const width of widths) {
    await p.cdp('Emulation.setDeviceMetricsOverride', { width, height: 780, deviceScaleFactor: 1, mobile: false })
    const over = await p.js(`await document.fonts.ready
      return [...document.querySelectorAll('html, .rpc-consent, .rpc-list, .rpc-destination, .verify-batch, .code-fallback, .review-method, .share-review, .review-card .footer, .review-calls, .batch, #batch-verification, .change, .call, .unknown-bytes, .review-calls .tap')]
        .filter(el => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0).map(el => [el.className || el.tagName, el.scrollWidth, el.clientWidth])`)
    expect({ width, over }).toEqual({ width, over: [] })
  }
}

const thresholdTx = async (id: number, n: bigint): Promise<Tx> => ({
  ...await noop(id), data: encodeFunctionData({ abi: parseAbi(['function changeThreshold(uint256)']), functionName: 'changeThreshold', args: [n] }),
})

test.skipIf(!enabled)('RPC confirmations use the active draft or signing link for the privacy warning', async () => {
  const p = await chrome.page(), tx = await thresholdTx(TWO, 1n)
  const check = async (privateLink: boolean) => {
    await p.until("document.querySelector('dialog.rpc-consent[open]')", 'RPC confirmation')
    expect(await p.js(`const d = document.querySelector('.rpc-consent')
      return [d.getAttribute('aria-describedby'), !!d.querySelector('#rpc-note.warn'), d.innerText.includes('Privacy warning'),
        d.querySelector('bdi').textContent, d.querySelector('[aria-label^="Edit"]').ariaLabel]`))
      .toEqual([privateLink ? 'rpc-note' : null, privateLink, privateLink, new URL(sb.rpc[TWO]).host, `Edit Chain ${TWO} RPC`])
    await p.click('Cancel')
  }
  for (const [draft, batch] of [['service', 'link'], ['onchain', 'link'], ['link', 'service'], ['link', 'onchain']] as const) {
    await p.go(`${app}#draft/${TWO}:${sb.team}/threshold%201/signing%20${draft}`)
    await p.click('Review 1 Safe')
    await check(draft === 'link')
    await p.until(p.button('Review 1 Safe'), 'the draft after cancellation')
    // Change just the fragment to keep the opposite draft alive behind the signing link.
    const encoded = await encodeBatch({ ...signingFixture(tx), signing: batch === 'service' ? undefined : batch })
    await p.js(`location.hash = ${JSON.stringify(encoded)}`)
    await p.click('Simulate')
    await check(batch === 'link')
  }
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('RPC consent keeps a protected preview unsigned, pins the edited endpoint and preserves existing proofs', async () => {
  const tx = await thresholdTx(TWO, 2n), b = signingFixture(tx), proof = await ownerProof(tx, A0)
  const encoded = await encodeBatch(b), access = await createAccess(encoded)
  const custom = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' }
    if (req.method === 'OPTIONS') return new Response(null, { headers })
    const result = await fetch(sb.rpc[tx.chainId], { method: 'POST', headers: { 'content-type': 'application/json' }, body: await req.text() })
    return Response.json(await result.json(), { headers })
  } })
  const p = await chrome.page(), seen = await observeRequests(p)
  const payloads = () => seen.filter(r => r.body.includes(tx.data.slice(2)))
  try {
    await p.go(`${app}#${await sealLink(access, encoded, encodeSigs(b, [proof]))}`)
    await unlock(p, access.code)
    await p.until(p.button('1 of 2 signed'), 'the original signature')
    const initial = await here(p)
    await p.click('Simulate')
    expect(await p.js("return document.querySelector('dialog #rpc-note.warn')?.textContent"))
      .toBe('Privacy warning: A simulation will send calldata to the listed RPC. Providers can log calldata. Signatures are never sent.')
    expect(await p.js("return document.querySelector('dialog bdi').textContent")).toBe(new URL(sb.rpc[tx.chainId]).host)
    await p.click('Cancel')
    expect(payloads()).toEqual([])
    await p.click('Simulate')
    await p.click(`Edit Chain ${tx.chainId} RPC`)
    expect(await p.js('return document.activeElement.id')).toBe(`rpc-${tx.chainId}`)
    const endpoint = custom.url.href + 'private-path?key=example-credential'
    await p.type(`#rpc-${tx.chainId}`, endpoint)
    await p.click('Close settings')
    await p.until("document.querySelector('dialog[open]')", 'the updated confirmation')
    expect(await p.js("return document.querySelector('dialog bdi').textContent")).toBe(custom.url.host)
    expect(await p.js("return document.querySelector('dialog').outerHTML")).not.toMatch(/private-path|example-credential/)
    await checkNoOverflow(p, [1260, 720, 320, 390, 441])
    const layout = () => p.js(`const card = document.querySelector('.review-calls').getBoundingClientRect()
      return ['.calls-tools .segs', '.call-sources .tap'].map(s => {
        const { left, top, width, height } = document.querySelector(s).getBoundingClientRect()
        return [left - card.left, top - card.top, width, height]
      })`)
    const before = await layout()
    expect(payloads()).toEqual([])
    await p.confirmRpc('Simulate')
    await p.until("document.querySelector('.simulate.good')?.textContent.trim() === 'Simulation Successful'", 'the unsigned preview')
    expect(await layout()).toEqual(before)
    expect(payloads().map(r => [r.url, r.method])).toEqual([[endpoint, 'eth_call'], [endpoint, 'eth_call']])
    expect(seen.some(r => r.body.includes(proof.sig.slice(2)) || r.body.includes(access.code))).toBe(false)
    expect(seen.some(r => r.method?.startsWith('eth_sign') || r.method === 'eth_estimateGas')).toBe(false)
    expect(await here(p)).toBe(initial)
    await connect(p, A1)
    await p.click('Sign transaction')
    await p.until(p.button('2 of 2 signed'), 'both original and new proof')
    expect(payloads().filter(r => r.method === 'eth_call').map(r => r.url)).toEqual([endpoint, endpoint, endpoint])
    await p.click('Execute')
    expect(await p.js("return document.querySelector('dialog #rpc-note.warn')?.textContent")).toContain('Safe signatures before you confirm')
    await p.click('Cancel')
    expect(seen.some(r => r.method === 'eth_estimateGas' || r.body.includes(proof.sig.slice(2)))).toBe(false)
  } finally { custom.stop(true); await leave(p) }
}, 30_000)

test.skipIf(!enabled)('an unavailable RPC can be retried and a new endpoint needs fresh confirmation even on the same host', async () => {
  const tx = await thresholdTx(TWO, 2n), p = await chrome.page(), requests = await observeRequests(p)
  await p.go(app + '#' + await encodeBatch(signingFixture(tx)))
  await connect(p, A0)
  await p.until(p.button('Sign transaction'), 'the owner can sign')
  const restore = await failRpc(p, sb.rpc[TWO])
  try {
    await p.click('Simulate')
    await p.confirmRpc('Simulate')
    await p.until("document.querySelector('.review-calls').innerText.includes('Simulation unavailable')", 'an unavailable RPC')
    expect(await p.text()).not.toContain('Would revert')
  } finally { await restore() }
  await p.click('Simulate again')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.simulate.good')?.textContent.trim() === 'Simulation Successful'", 'a successful retry')
  await p.click('Settings')
  await p.type('#chain-search', String(TWO))
  await p.js("document.querySelector('.chain-toggle').click()")
  await p.type(`#rpc-${TWO}`, sb.rpc[TWO] + '?key=rotated')
  await p.click('Close settings')
  await p.until(p.button('Sign transaction'), 'the owner can sign after changing RPC')
  expect(await p.js("return document.querySelector('.simulate').textContent.trim()")).toBe('Simulate')
  await p.click('Sign transaction')
  await p.click('Cancel')
  expect(requests.some(r => r.url.includes('rotated') && r.body.includes(tx.data.slice(2)))).toBe(false)
  expect(requests.some(r => r.method === 'eth_signTypedData_v4')).toBe(false)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a reverted preview shows its verdict, keeps the reason by Sign and allows another preview', async () => {
  const tx = await thresholdTx(TWO, 0n), p = await chrome.page()
  await p.go(app + '#' + await encodeBatch(signingFixture(tx)))
  await p.click('Simulate')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.simulate.bad')?.textContent.trim() === 'Simulation Reverted'", 'a definite revert')
  expect(await p.js("return document.querySelector('.sticky .errors').innerText")).toContain('GS202')
  expect(await p.js("return document.querySelector('.review-calls').innerText")).not.toContain('Would revert')
  await p.click('Simulation Reverted')
  await p.until("document.querySelector('dialog.rpc-consent[open]')", 'retry asks first')
  await p.click('Cancel')
  expect(await p.js("return document.querySelector('.simulate.bad').textContent.trim()")).toBe('Simulation Reverted')
  await leave(p)
}, 20_000)

test.skipIf(!enabled)('multichain simulation distinguishes reverts from queued nonces and requires an explicit signing override', async () => {
  const { threshold } = await readSafe(ONE, sb.team)
  const txs = [await thresholdTx(ONE, 2n), await thresholdTx(TWO, 0n), await thresholdTx(THREE, 3n)]
  txs[2].nonce++
  const p = await chrome.page(), seen = await observeRequests(p)
  await p.go(app + '#' + await encodeBatch({ ...signingFixture(txs[0]), txs }))
  await counts(p, [`0/${threshold}`, '0/2', '0/3'])
  await p.click('Simulate')
  expect(await p.js("return document.querySelector('#rpc-note').textContent")).toContain('the listed RPCs.')
  expect(await p.js("return [...document.querySelectorAll('dialog bdi')].map(el => el.textContent)"))
    .toEqual(txs.map(t => new URL(sb.rpc[t.chainId]).host))
  await checkNoOverflow(p)
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.sticky .errors') && !document.querySelector('.simulate .spin')", 'a predicted revert')
  expect(await p.js("return document.querySelector('.sticky .errors').innerText")).toContain('Would revert · GS202')
  expect(await p.js("return document.querySelector('.simulate').textContent.trim()")).toBe('1/3 passed')
  expect(await p.js(`return [...document.querySelectorAll('.transactions .grow-cell')].map(td =>
    [...td.querySelectorAll('div')].map(n => n.textContent.trim()).filter(t => /revert|Pending/.test(t)))`))
    .toEqual([[], ['Would revert · GS202'], ['Pending earlier transactions']])
  expect(await p.js("return !!document.querySelector('.transactions .details, .review-cell, .review-col')")).toBe(false)
  expect(seen.filter(r => r.url.startsWith(sb.rpc[THREE]) && r.body.includes(txs[2].data.slice(2)))).toHaveLength(1)
  await connect(p, A0)
  await p.click('Sign 3')
  expect(await p.js("return document.querySelector('dialog .errors').textContent")).toContain('GS202')
  await p.click('Cancel')
  expect(seen.some(r => r.method === 'eth_signTypedData_v4')).toBe(false)
  await p.click('Sign 3')
  await p.confirmRpc('Sign anyway')
  await counts(p, [`1/${threshold}`, '1/2', '1/3'])
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a tiny gas balance stays visible on a custom chain and blocks submission', async () => {
  const tx = await noop(TWO), b = signingFixture(tx), p = await chrome.page()
  const proofs = await Promise.all([A0, A1].map(a => ownerProof(tx, a)))
  await p.go(`${app}#${await encodeBatch(b)}.${encodeSigs(b, proofs)}`)
  await connect(p, EXECUTOR)
  const requests = await observeRequests(p)
  await p.js(`const send = window.fetch
    window.fetch = async (...args) => {
      const response = await send(...args)
      if (!args[1]?.body?.includes('"eth_getBalance"')) return response
      const result = await response.json()
      return Response.json({ ...result, result: '0x7' })
    }`)
  await p.click('Execute')
  await p.confirmRpc('Execute')
  await p.until("document.querySelector('.single-state .warn')?.textContent.includes('7 wei')", 'an exact balance in wei')
  expect(await p.js("return [...document.querySelectorAll('button:disabled')].some(b => b.textContent.trim() === 'Execute')")).toBe(true)
  expect(await p.js("return document.querySelector('.single-state').innerText")).not.toContain('Ready to execute')
  expect(requests.some(r => r.method === 'eth_sendTransaction')).toBe(false)
  await checkNoOverflow(p)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a viewer sees one non-owner notice for the entire batch in each signing mode', async () => {
  const txs = await Promise.all(SIMPLE_CHAIN_IDS.map(id => noop(id)))
  for (const signing of ['link', 'onchain', undefined] as const) {
    const p = await chrome.page()
    await p.go(app + '#' + await encodeBatch({ ...signingFixture(txs[0]), txs, signing }))
    await connect(p, EXECUTOR)
    await p.until("document.querySelector('.sticky')?.innerText.includes('Not an owner')", 'batch viewer status')
    expect((await p.text()).match(/Not an owner/g)).toHaveLength(1)
    expect(await p.js("return document.querySelectorAll('.transactions .count').length")).toBe(3)
    await leave(p)
  }
}, 30_000)

test.skipIf(!enabled)('pending and cached proposer access stay with Safe API when switching signing links in one tab', async () => {
  const p = await chrome.page(), txs = await Promise.all(SIMPLE_CHAIN_IDS.map(id => noop(id)))
  const service = { ...signingFixture(txs[0]), txs, signing: undefined }
  const deferLookup = () => p.js(`
    const send = window.fetch
    window.fetch = (url, init) => {
      if (!String(url).startsWith('${sb.service.url(TWO)}/api/v2/delegates/')) return send(url, init)
      window.fetch = send
      return new Promise(resolve => { window.failLookup = () => resolve(new Response('unavailable', { status: 400 })) })
    }`)
  const failLookup = () => p.js('window.failLookup(); delete window.failLookup; await new Promise(requestAnimationFrame)')
  const switchTo = async (signing: Batch['signing']) => {
    const batch = { ...service, signing }
    await p.js(`location.hash = ${JSON.stringify(await encodeBatch(batch))}`)
    await p.until(`document.querySelector('.fingerprint')?.textContent === '${batchId(batch)}' &&
      document.querySelectorAll('.transactions .count').length === 3`, 'the next batch with three loaded Safes')
    if (!signing) await p.until(`${p.button('Propose 1 of 3')} && !document.querySelector('.transactions .ico.load')`, 'proposer access on the second network only')
    expect((await p.text()).match(/Not an owner/g)).toHaveLength(signing ? 1 : 2)
    expect(await p.js("return document.querySelector('.batch-head > [role=status]')?.innerText")).toBe(signing ? 'Not an owner' : undefined)
    expect(await p.js("return !!document.querySelector('.transactions .ico.load')")).toBe(false)
    expect(await p.text()).not.toMatch(/Checking proposer access|Nothing left for you/)
  }
  sb.service.delegates.push({ chainId: TWO, safe: sb.team, delegate: EXECUTOR.address, delegator: A0.address, label: '', expiryDate: null })
  try {
    await p.go(app + '#' + await encodeBatch(service))
    await deferLookup()
    await connect(p, EXECUTOR)
    await p.until("window.failLookup && document.querySelector('.transactions [aria-label^=\"Checking whether you can propose\"]')", 'a pending proposer check')
    await switchTo('link')
    await switchTo('onchain')
    await failLookup()
    expect(await p.text()).not.toContain("Couldn't check whether you're a proposer")
    await switchTo(undefined)
    const requests = sb.service.requests.length
    await switchTo('link')
    await switchTo('onchain')
    expect(sb.service.requests.length).toBe(requests)
    await switchTo(undefined)
    await deferLookup()
    await p.click('Refresh')
    await p.until("window.failLookup", 'a fresh proposer check')
    await failLookup()
    expect(await p.text()).toContain("Couldn't check whether you're a proposer")
  } finally {
    sb.service.delegates.pop()
    await leave(p)
  }
}, 30_000)

test.skipIf(!enabled)('a non-owner can forward the original link and changing accounts restores the right step', async () => {
  const tx = await noop(THREE), b = signingFixture(tx)
  const proofs = await Promise.all([A0, A1].map(a => ownerProof(tx, a)))
  const url = `${app}#${await encodeBatch(b)}.${encodeSigs(b, proofs)}`
  const p = await chrome.page()
  await p.go(url)
  await p.until(p.button('2 of 3 signed'), 'two verified signatures')
  await connect(p, EXECUTOR)
  await p.until("document.querySelector('.batch-head > [role=status]') && document.querySelector('.batch-tools .share-action:enabled')", 'forwarding without signing')
  expect(await p.js("return [document.querySelector('.batch-head > [role=status]').innerText, document.querySelector('.batch-tools .share-action').innerText]")).toEqual(['Not an owner', 'Copy link'])
  expect(await p.js("return !!document.querySelector('.flow-stages, .share-action.glint, .signer')")).toBe(false)
  expect(await p.js("return document.querySelector('header .account').textContent.trim()")).toBe(short(EXECUTOR.address))
  for (const width of [320, 390, 680, 681, 1280]) {
    await p.cdp('Emulation.setDeviceMetricsOverride', { width, height: 780, deviceScaleFactor: 1, mobile: false })
    const aligned = await p.js(`
      await document.fonts.ready
      const box = sel => document.querySelector(sel).getBoundingClientRect()
      const status = box('.batch-head > [role=status]'), copy = box('.share-action'), details = box('.verify-toggle')
      const mid = r => r.top + r.height / 2
      return Math.abs(mid(status) - mid(copy)) <= 1 && Math.abs(mid(details) - mid(copy)) <= 1 && status.right < copy.left &&
        copy.right <= details.left && details.right < innerWidth && (innerWidth > 680 || copy.height >= 38)
    `)
    expect({ width, aligned }).toEqual({ width, aligned: true })
  }
  expect(await copyLinkOf(p)).toBe(url)
  await p.click('2 of 3 signed')
  const chips = `[...document.querySelectorAll('#signers .signer')].map(s => [s.className, s.querySelector('.tap').ariaDescription, s.querySelector('.avatar path').getAttribute('d')])`
  const before = await p.js(`return ${chips}`)
  expect(before).toHaveLength(2)
  await p.js("document.querySelector('header .account').click()")
  await connect(p, A4)
  await p.until(p.button('Sign transaction'), 'the remaining owner can sign')
  expect(await p.js("return !!document.querySelector('.batch-head > [role=status], .menu')")).toBe(false)
  await connect(p, A0)
  expect(await p.js("return [...document.querySelectorAll('.flow-stages .step-label')].map(s => s.innerText)")).toEqual(['Connected', 'Signed', 'Share'])
  expect(await p.js(`return ${chips}`)).toEqual(before)
  await connect(p, EXECUTOR)
  await p.js("navigator.clipboard.writeText = async () => { throw new Error('clipboard blocked') }")
  await p.click('Copy link with signatures')
  await p.until("document.activeElement.matches('textarea[aria-label=\"Text to copy\"]')", 'the full link selected for manual copy')
  expect(await p.js("return document.activeElement.value")).toBe(url)
  expect(await here(p)).toBe(url)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a phone can forward a pending proof and retry the owner check without changing the signed link', async () => {
  const tx = await noop(THREE), b = signingFixture(tx), proof = await ownerProof(tx, A0)
  const url = `${app}#${await encodeBatch(b)}.${encodeSigs(b, [proof])}`
  const p = await chrome.page()
  await p.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 780, deviceScaleFactor: 1, mobile: true })
  const restore = await failRpc(p, sb.rpc[THREE])
  await p.go(url)
  await p.until("document.querySelector('.single-link .refresh:enabled') && document.querySelector('.single-link .warn')", 'a visible retry')
  expect((await p.text()).match(/owner check pending/gi)).toHaveLength(1)
  expect(await p.js("return document.querySelector('.signature-counts').innerText")).toBe('1 pending')
  expect(await p.js("return [...document.querySelectorAll('.flow-buttons button')].map(b => b.innerText)")).toEqual(['Connect'])
  expect(await copyLinkOf(p)).toBe(url)
  await connect(p, EXECUTOR)
  expect(await p.text()).not.toContain('Not an owner')
  expect(await p.js("return !!document.querySelector('.batch-head > [role=status]')")).toBe(false)
  await restore()
  await p.click('Refresh')
  await p.until(p.button('1 of 3 signed'), 'a verified signature')
  expect(await p.js("return document.querySelector('.batch-head > [role=status]').innerText")).toBe('Not an owner')
  expect(await p.text()).not.toContain('pending')
  expect(await here(p)).toBe(url)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('protected mobile batches keep the access code separate and show execution at the threshold', async () => {
  const tx = await noop(THREE), b = signingFixture(tx), encoded = await encodeBatch(b)
  const access = await createAccess(encoded), proofs = await Promise.all([A0, A1, A4].map(a => ownerProof(tx, a)))
  const sigs = encodeSigs(b, proofs)
  const p = await chrome.page()
  await p.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 780, deviceScaleFactor: 1, mobile: true })
  await p.go(`${app}#${await sealLink(access, encoded, sigs)}`)
  await unlock(p, access.code)
  await p.until(p.button('3 of 3 signed'), 'the complete signature count')
  expect(await p.js("return [...document.querySelectorAll('.flow-stages .step-label')].map(s => s.innerText)")).toEqual(['Connect', 'Execute'])
  expect(await p.text()).not.toContain('Copy access code')
  expect(await p.js("return !!document.querySelector('.batch [aria-label=\"Protected by an access code\"]')")).toBe(true)
  await p.click('Batch details')
  expect(await p.text()).not.toMatch(/Copy signatures? only/)
  await p.click('Copy access code')
  expect(await p.copied()).toBe(access.code)
  await p.click('Batch details')
  const forward = await copyLinkOf(p)
  expect(forward).not.toContain(access.code)
  expect((await openLink(access, forward.split('#')[1])).sigs).toBe(sigs)
  await connect(p, EXECUTOR)
  await p.until(p.button('Execute'), 'explicit execution')
  expect(await p.js("return !!document.querySelector('.batch-head > [role=status]')")).toBe(false)
  expect(await p.js("return document.querySelectorAll('.flow-buttons button, button.exec').length")).toBe(1)
  expect(await here(p)).toBe(forward)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a compact link opens in a fresh browser, merges v3 signatures and stays pinned with an access code', async () => {
  const tx = { ...await noop(ONE, A1.address), data: `0x${'5b6100005b610004'.repeat(24)}61` as Hex }
  const b = signingFixture(tx)
  const filtered = [...compactBatches(b)].find(bytes => bytes[1] === 0xc1)!
  const encoded = deflateRawSync(filtered).toString('base64url')
  const older = await encodeBatch({ ...b, title: 'Earlier batch' })
  expect(inflateRawSync(Buffer.from(older, 'base64url'))[0]).toBe(3)
  const first = await ownerProof(tx, A0), second = await ownerProof(tx, A1)
  const sigs = encodeSigs(b, [first]), next = encodeSigs(b, [second])
  const p = await chrome.page()
  await fakeSourcify(p, () => ({ status: 404 }))
  await p.go(`${app}#${encoded}.${sigs}`)
  expect((await copyLinkOf(p)).endsWith('.' + sigs)).toBe(true)
  await addLinks(p, `${app}#${older}.${next}`, '1 signature added')
  const merged = readFile(fileText(await copyLinkOf(p)))
  expect(await decodeBatch(merged.batch)).toEqual(b)
  expect(merged.sigs).toBe(encodeSigs(b, [first, second]))
  const lock = await createAccess(encoded), sealed = await sealLink(lock, encoded, sigs)
  await p.go(`${app}#${sealed}`)
  await unlock(p, lock.code)
  expect(await copyLinkOf(p)).toBe(`${app}#${sealed}`)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a plain v3 batch can shrink under existing signatures but an access code pins its original bytes', async () => {
  const tx = { ...await noop(ONE, A1.address), data: `0x12345678${'ab'.repeat(512)}` as Hex }
  const b = signingFixture(tx), encoded = await encodeBatch(b)
  const raw = inflateRawSync(Buffer.from(await encodeBatch(b, 3), 'base64url'))
  expect(raw[0]).toBe(3)
  const longer = deflateRawSync(raw, { level: 0 }).toString('base64url')
  expect(longer.length).toBeGreaterThan(encoded.length)
  const sigs = encodeSigs(b, [await ownerProof(tx, A0)])
  const p = await chrome.page()
  await fakeSourcify(p, () => ({ status: 404 }))
  await p.go(`${app}#${longer}.${sigs}`)
  expect(await copyLinkOf(p)).toBe(`${app}#${encoded}.${sigs}`)
  const access = await createAccess(longer), sealed = await sealLink(access, longer, sigs)
  await p.go(`${app}#${sealed}`)
  await unlock(p, access.code)
  expect(await copyLinkOf(p)).toBe(`${app}#${sealed}`)
  await leave(p)
}, 30_000)

test.skipIf(!enabled)('a full Telegram message fits all 42 approvals, one more character switches to a file', async () => {
  const tx = await noop(THREE)
  const b = { ...signingFixture(tx), txs: Array.from({ length: 14 }, (_, i) => ({ ...tx, nonce: tx.nonce + i })) }
  const encoded = await encodeBatch(b)
  const proofs = await Promise.all(b.txs.flatMap((t, i) => [A0, A1, A4].map(async a => ({ ...await ownerProof(t, a), i }))))
  const indexed = encodeSigs(b, proofs), compact = encodeSigs(b, proofs, 35 + 65 * proofs.length)
  expect(indexed.length - compact.length).toBe(112)
  // Vary the hosting path to hit the exact limit, including the origin, hash and separator.
  const size = app.length + 1 + encoded.length + 1 + compact.length
  const url = (n: number) => app + 'x'.repeat(n - size) + '#' + encoded + '.' + indexed
  const sender = await chrome.page(), receiver = await chrome.page()
  await sender.go(url(MAX_MESSAGE))
  const text = await copyLinkOf(sender)
  expect(text).toHaveLength(4096)
  expect(text.endsWith('.' + compact)).toBe(true)
  expect(await signaturesFor(b, readFile(fileText(text)))).toEqual(await signaturesFor(b, { sigs: indexed }))
  await receiver.go(text)
  await receiver.until("document.querySelector('.signature-counts')?.textContent === '3 signers' && document.querySelectorAll('.count.full').length === 14", 'all approvals recovered')
  // An empty, non-final DEFLATE block makes an otherwise identical v3 batch a few bytes longer.
  // If shortening it brings back 112 characters of row numbers, prefer the smaller complete link.
  const longer = Buffer.concat([Buffer.from([0, 0, 0, 255, 255]), Buffer.from(encoded, 'base64url')]).toString('base64url')
  const edge = url(MAX_MESSAGE - (indexed.length - compact.length)).split('#')[0] + '#'
  expect(edge + encoded + '.' + indexed).toHaveLength(MAX_MESSAGE)
  const previous = edge + longer + '.' + compact
  expect(previous.length).toBeLessThan(MAX_MESSAGE)
  await sender.go(previous)
  expect(await copyLinkOf(sender)).toBe(previous)
  await sender.go(url(MAX_MESSAGE + 1))
  await sender.until(`document.querySelector('button[aria-label="Save file with signatures"]:not(:disabled)')`, 'the oversized file')
  expect(await sender.js(`return !!document.querySelector('.share-action[aria-label^="Copy"]')`)).toBe(false)
  await sender.cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 780, deviceScaleFactor: 1, mobile: true })
  // Headless Chrome can keep this window hidden behind the receiver even when focused.
  // Request one frame so it delivers the resize and media-query events.
  await sender.cdp('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } })
  await sender.until(sender.button('Save file with signatures'), 'the compact file action')
  expect(await sender.js(`return [...document.querySelectorAll('.flow-buttons button, .batch-tools .share-action')].map(b => [b.innerText, b.offsetHeight]).sort()`))
    .toEqual([['Connect', 44], ['Save file', 38]])
  expect(await here(sender)).toBe(url(MAX_MESSAGE + 1))
  await leave(sender)
  await leave(receiver)
}, 45_000)

test.skipIf(!enabled)('one click ignores supplied labels and drafts, and the wallet gets exactly the displayed transfer', async () => {
  const tx = { ...await noop(ONE, A1.address), value: '9007199254740993', data: '0x11223344556677889900aabbccdd' as Hex }
  const source = { ...signingFixture(tx), title: 'Misleading title', labels: { [tx.to.toLowerCase()]: 'Untrusted recipient' },
    src: { mode: 'replicate', source: 'Different action', loaded: { source: 'Different action', lines: 'threshold 1', note: 'Untrusted note' } } }
  const p = await chrome.page(), seen = await observeRequests(p)
  const asked = await fakeSourcify(p, () => ({ status: 404 }))
  await p.go(`${app}?tracking=ignore#${await encodeBatch(source)}`)
  await p.until("document.querySelector('.review-calls .undecoded') && document.querySelector('.signature-counts')?.innerText.startsWith('0 of ')", 'the unmatched call on the signing page')
  const contents = await p.js("return document.querySelector('main').innerText")
  expect(contents).toContain(tx.to)
  expect(contents).toContain(tx.data)
  expect(contents).toContain(tx.value + ' wei')
  expect(contents).not.toMatch(/Misleading|Untrusted|Different action/)
  expect(await p.js("return !!document.querySelector('#batch-credential')")).toBe(false)
  await checkNoOverflow(p)
  expect(await p.js("return document.querySelector('.fingerprint').getClientRects().length")).toBe(0)
  await p.click('Batch details')
  expect(await p.js("return document.querySelector('.fingerprint').innerText")).toBe(batchId(source))
  await checkNoOverflow(p)
  await p.js("document.querySelector('button.fingerprint').click()")
  expect(await p.copied()).toBe(batchKey(source))
  expect(await p.js("return document.querySelector('button.fingerprint.ok').innerText")).toBe(batchId(source))
  expect(await p.js("return !!document.querySelector('.tip.on')")).toBe(false)
  await p.click('Batch details')
  await connect(p, A0)
  await p.click('Sign transaction')
  await p.confirmRpc('Sign')
  await p.until("document.querySelector('.flow-stages li:nth-child(2).done .step-label')?.innerText === 'Signed'", 'one signature')
  const request = seen.filter(r => r.method === 'eth_signTypedData_v4')
  expect(request).toHaveLength(1)
  expect(JSON.parse(request[0].params[1])).toEqual(JSON.parse(walletTypedData(tx)))
  const shared = await copyLinkOf(p)
  expect(shared.startsWith(app + '#')).toBe(true)
  const clean = await decodeBatch(shared.split('#')[1].split('.')[0])
  expect(clean).toEqual({ ...source, title: '', labels: {}, src: null })
  expect(asked.map(askedFor)).toEqual([`${ONE} ${tx.to} abi,compilation.name`])
  expectPrivate(asked, [tx.data, safeTxHash(tx), 'tracking'])
  expect(seen.every(r => r.url.startsWith(sb.rpc[ONE]) || r.url === asked[0].url.href)).toBe(true)
  expect(await p.js(`return !!${p.button('Edit')}`)).toBe(false)
  const editor = await chrome.page()
  await editor.go(app)
  await editor.click('Continue with 3 Safes')
  await editor.click('Build transaction')
  await editor.click('Safe API')
  const field = 'textarea[aria-label="Transaction to copy"]'
  await editor.js(`window.saves = []; const save = Storage.prototype.setItem
    Storage.prototype.setItem = function(k, v) { window.saves.push(v); return save.call(this, k, v) }`)
  const [encoded, sigs] = shared.split('#')[1].split('.')
  await editor.type(field, `https://elsewhere.invalid/#${await encodeBatch(source)}.${sigs}`)
  await editor.until("document.querySelector('.payload textarea')?.value.includes('0x11223344')", 'the calls from the signed bytes')
  expect(await editor.js("return JSON.parse(document.querySelector('.payload textarea').value).transactions")).toEqual([{ to: tx.to, value: tx.value, data: tx.data }])
  expect(await editor.js("return document.querySelector('.signing .on').textContent.trim()")).toBe('Safe API')
  expect(await editor.js("return window.saves.join(' ')")).not.toMatch(new RegExp(`${encoded}|${sigs}|Misleading|Untrusted|Different action`))
  expect(await editor.js("return Object.keys(localStorage).filter(k => k.startsWith('safesync:link-proof:'))")).toEqual([])
  expect(await here(editor)).toBe(app)
  await leave(editor)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('Build transaction refuses ambiguous or damaged imports and unlocks protected calls locally', async () => {
  const p = await chrome.page(), asked = await fakeSourcify(p, () => ({ status: 404 }))
  const tx = { ...await noop(ONE), data: encodeFunctionData({ abi: parseAbi(['function getThreshold() view returns (uint256)']) }) }
  const b = signingFixture(tx), encoded = await encodeBatch(b), access = await createAccess(encoded)
  const sigs = encodeSigs(b, [await ownerProof(tx, A0)])
  const urls = [await encodeBatch({ ...b, txs: [tx, await noop(TWO)] }), encoded + '.broken', encoded + '.']
  const field = 'textarea[aria-label="Transaction to copy"]'
  await p.go(app)
  await p.click('Continue with 3 Safes')
  await p.click('Build transaction')
  await p.type(field, app + '#' + encoded)
  await p.until("document.querySelector('.payload .good')", 'the first import')
  for (const fragment of urls) {
    await p.type(field, app + '#' + fragment)
    await p.until("document.querySelector('.errors') && !document.querySelector('.payload .good')", 'the failed import cleared the previous calls')
    expect(await p.js(`return !!${p.button('Review 3 Safes')}`)).toBe(false)
    expect(await p.js("return document.querySelector('.payload textarea').value")).toBe('')
  }
  const locked = await sealLink(access, encoded, sigs)
  await p.click('Safe API')
  await p.type(field, fileText(app + '#' + locked))
  await p.until("document.querySelector('.unlock-source')", 'a protected payload')
  expect(await p.js("return !!document.querySelector('#source-code')")).toBe(false)
  expect(await p.js("return localStorage.getItem('safesync:draft')")).not.toContain(locked)
  await p.click('Private via URL')
  await p.type('#source-code', (await createAccess(encoded)).code)
  await p.click('Unlock')
  await p.until("document.querySelector('.errors')?.innerText.includes('does not match')", 'the incorrect code')
  expect(await p.js("return document.querySelector('#source-code').value")).toBe('')
  await checkNoOverflow(p)
  await p.type('#source-code', access.code)
  await p.click('Unlock')
  await p.until("document.querySelector('.payload .good')", 'the protected calls imported')
  expect(await p.js("return JSON.parse(document.querySelector('.payload textarea').value).transactions")).toEqual([{ to: tx.to, value: '0', data: tx.data }])
  await p.click('Review 3 Safes')
  await p.confirmRpc('Simulate')
  await p.until(p.button('Copy access code'), 'a separately protected new draft')
  expect(await p.js("return document.querySelector('#protect-link').checked")).toBe(true)
  await p.click('Copy access code')
  const fresh = await readAccess(await p.copied())
  expect(fresh.code).not.toBe(access.code)
  await p.click('Copy signing link')
  const opened = await openLink(fresh, (await p.copied()).split('#')[1])
  expect(opened.sigs).toBeUndefined()
  expect((await decodeBatch(opened.batch)).txs).toHaveLength(3)
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")).toEqual({ signing: 'link' })
  expect(await p.js("return JSON.stringify(localStorage)")).not.toMatch(new RegExp(`${access.code}|${locked}|${sigs}`))
  await p.click('← Back')
  await p.click('Safe API')
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft')).source")).toBe('')
  expect(await p.js("return localStorage.getItem('safesync:draft')")).not.toContain(tx.data)
  expect(asked).toEqual([])
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('encrypted files and URLs reveal no batch or requests before a valid code, including after navigation', async () => {
  const data = `0x${Array.from(crypto.getRandomValues(new Uint8Array(5000)), b => b.toString(16).padStart(2, '0')).join('')}` as Hex
  const tx = { ...await noop(ONE, A1.address), data }
  const b = signingFixture(tx), encoded = await encodeBatch(b)
  const access = await createAccess(encoded), wrong = await createAccess(encoded)
  const proof = await ownerProof(tx, A0), sigs = encodeSigs(b, [proof])
  const url = `${app}#${await sealLink(access, encoded, sigs)}`
  const p = await chrome.page(), requests = await observeRequests(p)
  await captureFile(p)
  await p.go(url)
  const locked = `document.querySelector('#batch-credential') && !document.querySelector('.batch, .transactions, .wallet')`
  await p.until(locked, 'locked batch with no wallet actions')
  await checkNoOverflow(p)
  expect(await p.text()).not.toContain(tx.to)
  expect(await p.text()).not.toContain(tx.data)
  expect(requests).toEqual([])
  await p.type('#batch-credential', wrong.code)
  await p.click('Unlock batch')
  await p.until(`${locked} && document.querySelector('.verify-batch .errors')`, 'wrong code refused')
  expect(requests).toEqual([])
  expect(await p.js("return document.querySelector('#batch-credential').value")).toBe('')
  await unlock(p, access.code)
  await p.until("document.querySelector('.signer-toggle')?.innerText.startsWith('1 of ')", 'one verified signature')
  await p.js("document.querySelector('.signer-toggle').click()")
  await p.click('Batch details')
  await p.js("navigator.clipboard.writeText = async () => { throw new Error('Clipboard unavailable') }")
  await p.click('Copy access code')
  await p.until("document.querySelector('.code-fallback input')", 'manual code copy')
  expect(await p.js("return document.querySelector('.code-fallback input').value")).toBe(access.code)
  await checkNoOverflow(p)
  await p.click('Hide code')
  expect(await p.text()).not.toContain(access.code)
  expect(await p.text()).not.toMatch(/Copy signatures? only/)
  const secretData = [access.code, wrong.code, tx.data, encoded, sigs, proof.sig, safeTxHash(tx)]
  await p.until("Object.keys(localStorage).some(k => k.startsWith('safesync:private:'))", 'an encrypted recovery record')
  const retained = await p.js('return JSON.stringify([location.href, history.state, localStorage, sessionStorage])')
  for (const sensitive of secretData) expect(retained).not.toContain(sensitive)
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every(r => r.url.startsWith(sb.rpc[ONE]))).toBe(true)
  expect(requests.some(r => r.body.includes(tx.data.slice(2)))).toBe(false)
  expect(requests.some(r => r.body.includes(access.code) || r.body.includes(proof.sig.slice(2)))).toBe(false)
  const next = await sealLink(wrong, encoded)
  await p.js(`location.hash = ${JSON.stringify(next)}`)
  await p.until(locked, 'a different encrypted URL locks again')
  expect(await p.text()).not.toContain(tx.to)
  const before = requests.length
  await p.type('#batch-credential', access.code)
  await p.click('Unlock batch')
  await p.until(`${locked} && document.querySelector('.errors')`, 'the last code rejected for the new link')
  expect(requests.length).toBe(before)
  await dropFile(p, 'protected.txt', fileText(url))
  await p.until(`${locked} && !document.querySelector('.errors')`, 'locked batch file')
  await unlock(p, access.code)
  await p.until("document.querySelector('.signer-toggle')?.innerText.startsWith('1 of ')", 'one verified signature')
  await p.js("document.querySelector('.signer-toggle').click()")
  const second = await ownerProof(tx, A1)
  await dropFile(p, 'another.txt', fileText(`${app}#${await sealLink(access, encoded, encodeSigs(b, [second]))}`))
  await p.until("document.querySelectorAll('.signers .signer').length === 2", 'the other file merged')
  const save = `document.querySelector('.share-action:enabled:is([aria-label="Save signed file"], [aria-label="Save file with signatures"])')`
  await p.until(save, 'the complete encrypted file')
  expect(await p.js(`return !!document.querySelector('.share-action[aria-label^="Copy"]')`)).toBe(false)
  const joined = await here(p)
  expect((await openLink(access, joined.split('#')[1])).sigs).toBe(encodeSigs(b, [proof, second]))
  await p.js(`${save}.click()`)
  await p.until('!!window.__saved', 'the encrypted download')
  expect(await p.js('return window.__savedAs')).toBe('safe-sync-private.txt')
  const file = await p.js('return window.__saved')
  expect(file).toBe(fileText(joined))
  for (const sensitive of secretData) expect(file).not.toContain(sensitive)
  expect(requests.some(r => r.body.includes(proof.sig.slice(2)) || r.body.includes(second.sig.slice(2)))).toBe(false)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('a forwarded link counts only signatures over these exact bytes from current Safe owners', async () => {
  const tx = await noop(ONE, A0.address), b = signingFixture(tx), encoded = await encodeBatch(b)
  const other = { ...b, txs: [{ ...tx, value: '1' }] }
  const different = await ownerProof(other.txs[0], A0), correct = await ownerProof(tx, A1)
  const p = await chrome.page(), seen = await observeRequests(p)
  await p.go(`${app}#${encoded}.${encodeSigs(other, [different])}`)
  await p.until("document.querySelector('.invalid-batch')", 'a mismatched bundle rejected')
  expect(await p.text()).toContain('different batch')
  expect(seen).toEqual([])
  const signed = `${app}#${encoded}.${encodeSigs(b, [different, correct])}`
  await p.go(signed)
  await p.until("document.querySelector('.signer-toggle')?.innerText.startsWith('1 of ')", 'one verified signature')
  expect(await p.js(`const toggle = document.querySelector('.signer-toggle')
    toggle.focus()
    toggle.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    return !!document.querySelector('.tip.on, .signer-toggle[title]')`)).toBe(false)
  await p.js("document.querySelector('.signer-toggle').click()")
  await p.until("document.querySelector('.batch [role=alert]') && document.querySelector('.signer')", 'an invalid proof explained')
  expect(await p.text()).toContain('Excluded signatures')
  expect(await p.js("return [...document.querySelectorAll('.signer .tap')].map(x => x.dataset.tip)")).toEqual([A1.address])
  expect(await copyLinkOf(p)).toBe(`${app}#${encoded}.${encodeSigs(b, [correct])}`)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('a fresh on-chain hash mismatch stops signing before the wallet is asked', async () => {
  const tx = await noop(ONE), b = signingFixture(tx), p = await chrome.page(), requests = await observeRequests(p)
  await p.go(`${app}#${await encodeBatch(b)}`)
  await connect(p, A0)
  await p.until(p.button('Sign transaction'), 'a checked row')
  // Only the confirmed read should send the transaction for verification.
  expect(requests.some(r => r.body.includes(hashSelector))).toBe(false)
  let checked = 0
  p.on('Fetch.requestPaused', async ({ requestId, request }) => {
    if (!request.postData?.includes(hashSelector)) return p.cdp('Fetch.continueRequest', { requestId })
    const { id } = JSON.parse(request.postData)
    checked++
    await p.cdp('Fetch.fulfillRequest', { requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
      body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: '0x' + '99'.repeat(32) })).toString('base64') })
  })
  await p.cdp('Fetch.enable', { patterns: [{ urlPattern: `${sb.rpc[ONE]}*` }] })
  await p.click('Sign transaction')
  await p.confirmRpc('Sign')
  await p.until(`/Verification failed|Hash mismatch/.test(document.body.innerText) && !${p.button('Sign transaction')}`, 'the verification error')
  expect(checked).toBeGreaterThan(0)
  expect(requests.some(r => r.method === 'eth_signTypedData_v4' || r.method === 'eth_sendTransaction')).toBe(false)
  expect(await p.js("return !!document.querySelector('.signers, .signer-toggle')")).toBe(false)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('a long proposer list travels as one file and opens locally without a wallet approval', async () => {
  const p = await chrome.page()
  await captureFile(p)
  const delegates = Array.from({ length: 50 }, (_, i) => getAddress('0x' + (1000 + i).toString(16).padStart(40, '0')))
  const adds = delegates.map(d => `/+${d}:${'a'.repeat(44)}`).join('')
  await p.go(`${app}#proposers/${ONE}:${sb.team}${adds}`)
  await p.click('Save as file')
  await p.until('!!window.__saved', 'a proposer file')
  const file = await p.js('return window.__saved')
  expect(file.length).toBeGreaterThan(MAX_MESSAGE)
  expect(await p.js('return window.__savedAs')).toBe('safe-sync-proposers.txt')
  expect(file.endsWith(adds)).toBe(true)
  await p.go(app)
  await p.until("document.querySelector('.card')", 'ready to import')
  await dropFile(p, 'safe-sync-proposers.txt', file.replace(app, 'https://other.example/'))
  await p.until("document.querySelectorAll('.delegate-address').length >= 50", 'all the proposed additions')
  expect(await p.js("return [...document.querySelectorAll('.delegate-address')].map(el => el.textContent)")).toEqual(delegates)
  expect(await here(p)).toBe(file)
  await leave(p)
}, 45_000)

test.skipIf(!enabled)('proposer links show exact addresses, reject conflicting changes and require fresh approval', async () => {
  const p = await chrome.page(), requests = await observeRequests(p)
  const delegate = EXECUTOR.address, path = `proposers/${ONE}:${sb.team}`
  const add = `${path}/+${delegate}:Operator`, remove = `${path}/-${delegate}`
  await p.go(`${app}#${add}/-${delegate}`)
  await p.until(`/More than one change/.test(document.body.innerText)`, 'the conflicting proposer changes rejected')
  expect(await p.js("return !!document.querySelector('.roster')")).toBe(false)
  expect(requests).toEqual([])
  await p.go(`${app}#${add}`)
  await p.until("document.querySelector('.delegate-address')", 'the address of the proposed delegate')
  expect(await p.js("return document.querySelector('.delegate-address').textContent")).toBe(delegate)
  expect(await p.js("return document.querySelector('.p-safes').innerText")).toContain(sb.team)
  await p.click('Copy link')
  expect(await p.copied()).toContain(delegate)
  expect(await p.js("return document.querySelector('.proposers-card .copy-confirm').textContent")).toBe('Copied!')
  await p.until("document.querySelector('.footer .connect')", 'connect to propose')
  expect(await p.js("return document.querySelectorAll('.wallet').length")).toBe(1)
  await checkNoOverflow(p)
  await connect(p, A0)
  expect(await p.js("return !!document.querySelector('header .account')")).toBe(true)
  await p.click('Add 1 proposer')
  await p.until("!location.hash.includes('+') && /Added ✓/.test(document.body.innerText)", 'an approved addition')
  expect(sb.service.delegates.some(d => d.delegate === delegate && d.chainId === ONE)).toBe(true)
  await p.until(`document.querySelector('.proposer .who bdi')?.dataset.tip?.includes('${A0.address}')`, 'the actual proposer author')
  await p.js(`location.hash = ${JSON.stringify(remove)}`)
  await p.click('Remove 1 proposer')
  await p.until("/Removed ✓/.test(document.body.innerText)", 'a separately approved removal')
  expect(sb.service.delegates.some(d => d.delegate === delegate && d.chainId === ONE)).toBe(false)
  expect(requests.filter(r => r.method === 'eth_signTypedData_v4')).toHaveLength(2)
  await leave(p)
}, 45_000)

/** Opens the publish dialog from the batch's details, where it takes a deliberate second click. */
async function openPublish(p: Page, details: string) {
  if (await p.js("return document.querySelector('#batch-verification').hidden")) await p.click(details)
  await p.click('Publish to Safe API')
  await p.until("document.querySelector('dialog.rpc-consent[open]')", 'the publish confirmation')
}
const listed = (tx: Tx) => sb.service.txs.get(safeTxHash(tx))?.confirmations.map(c => c.owner).sort()

test.skipIf(!enabled)('a private batch goes to the Safe API only once confirmed, with every signature it holds', async () => {
  const txs = await build3([TWO, THREE], `${sb.team} getOwners()`)
  const batch: Batch = { title: '', created: Date.now(), txs, labels: {}, src: null, signing: 'link' }
  const held = encodeSigs(batch, [{ i: 0, owner: A1.address, sig: normalizeSig(await A1.sign({ hash: safeTxHash(txs[0]) })) }])
  const p = await chrome.page()
  sb.service.requests.length = 0
  await p.go(`${app}#${await encodeBatch(batch)}.${held}`)
  await counts(p, ['1/2', '0/3'])
  // One of the two has no owner's signature yet, which is all the Safe API needs to list it.
  await p.click('Batch details')
  const button = `[...document.querySelectorAll('#batch-verification button')].find(b => b.textContent.trim() === 'Publish to Safe API')`
  expect(await p.js(`const b = ${button}; return [b.disabled, b.dataset.tip]`)).toEqual([true, "Each transaction needs an owner's signature first"])
  await connect(p, A0)
  await p.click('Sign 2')
  await p.confirmRpc('Sign')
  await counts(p, ['2/2', '1/3'])
  const link = await here(p)

  // Cancel has the focus, so neither Enter nor Escape publishes. Nothing has been sent by then.
  await openPublish(p, 'Batch details')
  // The panel's actions start at one edge, together on a line where they fit.
  const lefts = `[...document.querySelectorAll('.batch-actions .icon')].map(e => Math.round(e.getBoundingClientRect().left))`
  for (const [width, lines] of [[1260, 1], [340, 2]] as const) {
    await p.cdp('Emulation.setDeviceMetricsOverride', { width, height: 780, deviceScaleFactor: 1, mobile: false })
    expect(await p.js(`const edge = Math.round(document.querySelector('#batch-verification p').getBoundingClientRect().left), left = ${lefts}
      return [new Set([...document.querySelectorAll('.batch-actions button')].map(b => b.getBoundingClientRect().top)).size, left.filter(x => Math.abs(x - edge) <= 1).length]`)).toEqual([lines, lines])
  }
  expect(await p.js(`const d = document.querySelector('dialog.rpc-consent'); return [d.querySelector('h2').innerText, document.activeElement.innerText, d.querySelector('p').innerText.includes("can't be undone")]`))
    .toEqual(['Publish 2 transactions to Safe API?', 'Cancel', true])
  await checkNoOverflow(p)
  await p.click('Cancel')
  await p.until("!document.querySelector('dialog.rpc-consent')", 'the dialog closed')
  expect(await here(p)).toBe(link)
  expect(sb.service.requests).toEqual([])
  expect(txs.map(listed)).toEqual([undefined, undefined])

  await openPublish(p, 'Batch details')
  await p.click('Publish')
  await p.until("document.querySelector('.verify-toggle')?.innerText === 'Safe API'", 'the same batch on the Safe API')
  await p.until("!document.querySelector('.phase, .spin') && !/Retry upload/.test(document.body.innerText)", 'the uploads done')
  for (let i = 0; txs.some((tx, n) => listed(tx)?.length !== 2 - n); i++) { if (i > 100) throw new Error(`Listed ${JSON.stringify(txs.map(listed))}`); await Bun.sleep(100) }
  expect(txs.map(listed)).toEqual([[A0.address, A1.address].sort(), [A0.address]])
  await counts(p, ['2/2', '1/3'])
  const shared = await here(p), opened = await decodeBatch(shared.split('#')[1])
  expect([opened.signing, opened.txs]).toEqual([undefined, txs])

  // The Safe API's link needs nothing else, and Back still has the private batch.
  const other = await chrome.page()
  await other.go(shared)
  await counts(other, ['2/2', '1/3'])
  await p.js('history.back()')
  await p.until("document.querySelector('.verify-toggle')?.ariaLabel === 'Batch details'", 'the private batch again')
  await counts(p, ['2/2', '1/3'])
  expect(await here(p)).toBe(link)
  await Promise.all([p, other].map(leave))
  for (const tx of txs) sb.service.txs.delete(safeTxHash(tx))
}, 60_000)

test.skipIf(!enabled || !process.env.ROOMS_PORT)('a room is published with the signatures it collected, and stops being read', async () => {
  const [tx] = await build3([THREE], `${sb.team} getThreshold()`), host = 'https://safe-sync-rooms.wavey.info', relay = `http://127.0.0.1:${process.env.ROOMS_PORT}`
  const real = globalThis.fetch
  globalThis.fetch = ((url: any, init: any) => real(String(url).replace(host, relay), init)) as typeof fetch
  let secret: string
  try { secret = await createRoom(await encodeBatch({ title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })) } finally { globalThis.fetch = real }
  const p = await chrome.page()
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `const original = window.fetch; window.reads = 0
    window.fetch = (url, init) => { if (String(url).endsWith('/read')) reads++; return original(String(url).replace('${host}', '${relay}'), init) }` })
  sb.service.requests.length = 0
  await p.go(`${app}#r/${secret}`)
  await connect(p, A0)
  await p.click('Sign transaction')
  await p.confirmRpc('Sign')
  await p.until("document.querySelector('.step-note')?.innerText === 'Shared'", 'the signature in the room')
  expect(sb.service.requests).toEqual([])
  await openPublish(p, 'Room details')
  expect(await p.js("return document.querySelector('dialog.rpc-consent h2').innerText")).toBe('Publish to Safe API?')
  await p.click('Publish')
  for (let i = 0; !listed(tx)?.length; i++) { if (i > 100) throw new Error('Not listed'); await Bun.sleep(100) }
  expect(listed(tx)).toEqual([A0.address])
  await p.until("document.querySelector('.verify-toggle')?.innerText === 'Safe API' && document.querySelector('.signature-counts')?.innerText === '1 of 3 signed'", 'the room on the Safe API')
  const reads = await p.js('return reads')
  await p.js("window.dispatchEvent(new Event('focus'))")
  await Bun.sleep(5500) // longer than a room waits between reads
  expect(await p.js('return reads')).toBe(reads)
  await leave(p)
  sb.service.txs.delete(safeTxHash(tx))
}, 60_000)
