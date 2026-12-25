// Layout, focus and recovery in the built page. A real Safe on three isolated local chains, no remote services.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { createWalletClient, encodeAbiParameters, http, publicActions, toFunctionSelector } from 'viem'
import { build } from '../scripts/build'
import { decodeBatch, encodeBatch, execData, normalizeSig, parseActions, prepareTarget, safeTxHash, short, walletTypedData, type Tx } from '../src/safe'
import * as service from '../src/service'
import { fileText } from '../src/sharing'
import { startChrome, type Page } from './chrome'
import { ACCOUNTS, SIMPLE_CHAIN_IDS, startSandbox, type Sandbox } from './sandbox'

const enabled = !!Bun.which('anvil') && !!process.env.CHROME && await Bun.file(process.env.CHROME).exists()
const ui = test.skipIf(!enabled)
let sb: Sandbox, chrome: Awaited<ReturnType<typeof startChrome>>, server: ReturnType<typeof Bun.serve>, app: string, executedLink: string

beforeAll(async () => {
  if (!enabled) return
  sb = await startSandbox({ simple: true, rps: 1000 })
  // Same owners everywhere. Only the last threshold differs.
  const chainId = SIMPLE_CHAIN_IDS[2]
  const tx = (await prepareTarget({ chainId, safe: sb.team }, parseActions('threshold 1').actions, {})).tx!
  const payload = JSON.parse(walletTypedData(tx)); delete payload.types.EIP712Domain
  const sigs = await Promise.all(ACCOUNTS.slice(0, 2).map(async o => ({ owner: o.address, sig: normalizeSig(await o.signTypedData(payload)) })))
  const w = createWalletClient({ account: ACCOUNTS[0], transport: http(sb.rpc[chainId]) }).extend(publicActions)
  await w.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: sb.team, data: execData(tx, sigs, 2), chain: null }) })
  const cfg = {
    runId: String(Date.now()), rpcs: sb.rpc, settings: sb.settings, walletOnly: true, fast: true,
    accounts: ACCOUNTS.map(a => ({ address: a.address, label: 'Test' })),
    draft: { ...sb.draft, signing: 'link' },
  }
  const boot = `window.__SANDBOX__=${JSON.stringify(cfg)};\n${await Bun.file(new URL('sandbox-wallet.js', import.meta.url)).text()}`
  const html = (await build()).replace('<head>', () => `<head><script>${boot}</script>`)
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(html, { headers: { 'content-type': 'text/html' } }) })
  app = server.url.toString()
  executedLink = app + '#' + await encodeBatch({ title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })
  chrome = await startChrome(process.env.CHROME!)
}, 120_000)
afterEach(() => chrome?.closePages())
afterAll(() => { chrome?.stop(); server?.stop(true); sb?.stop() })

async function load() {
  const p = await chrome.page()
  await p.go(app)
  await p.until(p.button('Continue with 3 Safes'), 'the local Safe on all three chains')
  return p
}
const click = (p: Page, selector: string) => p.js(`document.querySelector(${JSON.stringify(selector)}).click()`)
const keys = async (p: Page, key: string, code: number) => {
  for (const type of ['keyDown', 'keyUp']) {
    const text = type === 'keyDown' && key === 'Enter' ? '\r' : undefined
    await p.cdp('Input.dispatchKeyEvent', { type, key, code: key, text, windowsVirtualKeyCode: code })
  }
}
const resize = (p: Page, width: number) => p.cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })

// Measure text lines, not just their containers. The middle choice is a link or a button depending on the screen.
const measureChoices = `
  await document.fonts.ready
  const issues = []
  const same = (a, b) => Math.abs(a - b) <= 1
  const cx = r => r.left + r.width / 2
  const rows = [...document.querySelectorAll('.choices .segs')].map(group => [...group.children])
  const proposers = !!document.querySelector('.p-safes')
  if (rows.length !== (proposers ? 1 : 2) || rows.some(r => r.length !== 3)) return ['missing choices']
  if (proposers) {
    const method = document.querySelector('.fixed-method'), label = method.previousElementSibling
    const a = method.getBoundingClientRect(), b = label.getBoundingClientRect()
    if (!same(a.top + a.height / 2, b.top + b.height / 2) || b.right > a.left || method.scrollWidth > method.clientWidth + 1) issues.push('fixed method misaligned')
  }
  const grids = rows.map(row => row.map(el => {
    const cell = el.getBoundingClientRect(), icon = el.querySelector('svg').getBoundingClientRect()
    const text = el.querySelector('.choice-text')
    const range = document.createRange()
    range.selectNodeContents(text)
    const lines = [...range.getClientRects()].filter(r => r.width > 1)
    if (el.scrollWidth > el.clientWidth + 1) issues.push(el.innerText + ' overflows')
    if (getComputedStyle(el).display === 'grid') {
      if (!same(cx(cell), cx(icon))) issues.push(el.innerText + ' icon is off center')
      for (const top of new Set(lines.map(l => l.top))) {
        const parts = lines.filter(l => l.top === top)
        const center = (Math.min(...parts.map(l => l.left)) + Math.max(...parts.map(l => l.right))) / 2
        if (!same(cx(cell), center)) issues.push(el.innerText + ' line is off center')
      }
    } else if (!same(cx(cell), (icon.left + text.getBoundingClientRect().right) / 2)) issues.push(el.innerText + ' content is off center')
    return { x: cell.left, w: cell.width, h: cell.height, iconY: icon.top - cell.top,
      first: Math.min(...lines.map(l => l.top)) - cell.top, last: Math.max(...lines.map(l => l.bottom)) - cell.top }
  }))
  grids.forEach(row => row.forEach((cell, i) => {
    if (!same(cell.x, grids[0][i].x)) issues.push('misaligned columns')
    for (const k of ['w','h','iconY','first','last']) if (!same(cell[k], grids[0][0][k])) issues.push(k + ' differs in column ' + i)
  }))
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth) issues.push('page overflows')
  return issues
`

ui('Action aligns all six icons and text lines at narrow, wide and breakpoint widths', async () => {
  const p = await load()
  await p.click('Continue with 3 Safes')
  for (const width of [320, 375, 390, 480, 560, 561, 660, 661, 720, 721, 810, 811, 1024, 1440]) {
    await resize(p, width)
    expect({ width, issues: await p.js(measureChoices) }).toEqual({ width, issues: [] })
  }
  await resize(p, 390)
  await click(p, '.choices a')
  await p.until("document.querySelector('.p-safes')", 'the proposer editor')
  for (const width of [320, 390, 660, 661, 810, 811, 1280]) {
    await resize(p, width)
    expect({ width, issues: await p.js(measureChoices) }).toEqual({ width, issues: [] })
  }
}, 30_000)

ui('Network names, warnings and signature counts share the available width without breaking words', async () => {
  const p = await load()
  // Keep the real warning and checkbox from the three-chain fixture. Exercise longer labels and counts too.
  await p.js(`
    const grid = document.querySelector('.network-grid')
    const warning = grid.querySelector('.network.drift')
    grid.replaceChildren(...['Creditcoin', 'Arbitrum Nova', 'Base Sepolia', 'ETH Sepolia'].map((name, i) => {
      const button = warning.cloneNode(true)
      button.querySelector('.network-text > span').textContent = name
      button.querySelector('.network-count > span').textContent = i ? '5/9' : '12/23'
      return button
    }))
    await document.fonts.ready
  `)
  for (const width of [320, 375, 460, 461, 610, 611, 625, 720, 820, 821, 837, 1280]) {
    await resize(p, width)
    const issues = await p.js(`
      const issues = []
      for (const button of document.querySelectorAll('.network')) {
        const name = button.querySelector('.network-text > span')
        const range = document.createRange()
        range.selectNodeContents(name)
        if (range.getClientRects().length > (innerWidth <= 460 ? name.textContent.split(' ').length : 1)) issues.push(name.textContent)
        const count = button.querySelector('.network-count').getBoundingClientRect()
        const tick = button.querySelector('.tick').getBoundingClientRect()
        if (count.right > tick.left || button.scrollWidth > button.clientWidth + 1) issues.push('overflow ' + name.textContent)
      }
      return issues
    `)
    expect({ width, issues }).toEqual({ width, issues: [] })
  }
}, 30_000)

ui('One available chain has one toggle and no redundant bulk controls', async () => {
  const p = await chrome.page()
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const send = window.fetch
    window.fetch = (url, init) => {
      if (init?.body && !String(url).startsWith('${sb.rpc[SIMPLE_CHAIN_IDS[0]]}')) {
        const request = JSON.parse(init.body)
        if (request.method === 'eth_getCode') return Promise.resolve(Response.json({jsonrpc:'2.0', id:request.id, result:'0x'}))
      }
      return send(url, init)
    }` })
  await p.go(app)
  await p.until(p.button('Continue with 1 Safe'), 'the only deployed Safe')
  expect(await p.js("return document.querySelectorAll('.network, .chain-tools').length")).toBe(1)
  await click(p, '.network')
  expect(await p.js("return document.querySelector('.footer .primary').disabled")).toBe(true)
  await click(p, '.network')
  await p.click('Continue with 1 Safe')
  await p.until("document.querySelector('.choices')", 'single-chain configuration')
}, 30_000)

ui('Discovery distinguishes a threshold-only change, supports bulk selection and guards incomplete owner edits', async () => {
  const p = await load()
  expect(await p.js("return [...document.querySelectorAll('.network.drift')].map(b => b.dataset.tip)")).toEqual([expect.stringContaining('different threshold')])
  await click(p, '.comparison summary')
  expect((await p.text()).replace(/\s+/g, ' ')).toContain('Threshold 1 instead of 2')
  await click(p, '.network.drift')
  expect(await p.text()).toContain('Both selected Safes share the same owners and threshold.')
  await click(p, '.network.drift')
  await p.click('Clear all')
  expect(await p.js("return document.querySelector('.footer .primary').disabled")).toBe(true)
  await p.click('Select all')
  await p.click('Continue with 3 Safes')
  const owners = "return [...document.querySelectorAll('.owners .owner .person')].map(el => el.textContent)"
  const initial = await p.js(owners)
  expect(initial.length).toBeGreaterThan(0)
  await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  for (const width of [320, 390, 561, 810, 1280]) {
    await resize(p, width)
    const aligned = await p.js(`
      const logos = [...document.querySelectorAll('.scope .logo')].map(el => el.getBoundingClientRect()).filter(r => r.width)
      if ([...document.querySelectorAll('.owner .person .avatar')].some(el => !el.getBoundingClientRect().width)) return false
      const actions = [...document.querySelectorAll('.owner .actions .icon-btn')]
      const ref = document.querySelector('.reference-select').getBoundingClientRect()
      const threshold = document.querySelector('.reference .check select').getBoundingClientRect()
      if (innerWidth > 560 && (ref.top !== threshold.top || ref.height !== threshold.height)) return false
      return (innerWidth <= 560 || logos.length === 3) && logos.every((r, i) => !i || r.left > logos[i - 1].right) &&
        actions.length === ${initial.length * 2} && actions.every((el, i) => {
          const r = el.getBoundingClientRect(), icon = el.querySelector('.icon').getBoundingClientRect()
          return r.width >= 38 && r.height >= 38 && icon.width > 0 && el.dataset.tip &&
            el.getAttribute('aria-label').startsWith(i % 2 ? 'Remove 0x' : 'Swap 0x') &&
            Math.abs(r.left + r.width / 2 - icon.left - icon.width / 2) < 1 &&
            Math.abs(r.top + r.height / 2 - icon.top - icon.height / 2) < 1
        })
    `)
    expect({ width, aligned }).toEqual({ width, aligned: true })
  }
  await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: false })
  await click(p, '.owner .danger')
  expect(await p.js("return document.activeElement.textContent.trim()")).toBe('Undo')
  await click(p, '[data-undo="0"]')
  expect(await p.js(owners)).toEqual(initial)
  await click(p, '.reference-select')
  await click(p, '#reference-options [role=option]:nth-child(3)')
  expect(await p.js("return document.querySelector('select[aria-label=Threshold]').value")).toBe('1')
  await p.click('Undo reference change')
  expect(await p.js(owners)).toEqual(initial)
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")).toEqual({ signing: 'link' })
  await click(p, '[data-swap="0"]')
  expect(await p.js('return document.activeElement.dataset.owner')).toBe('0')
  await p.click('Review 3 Safes')
  expect(await p.text()).toContain('Enter an address or undo')
  expect(await p.js("return document.activeElement.getAttribute('aria-invalid')")).toBe('true')
  await p.type('[data-owner="0"]', ACCOUNTS[1].address)
  expect(await p.text()).toContain('Already in the owner list.')
  await keys(p, 'Escape', 27)
  expect(await p.js('return document.activeElement.dataset.swap')).toBe('0')
}, 30_000)

ui('Reference picker supports keyboard and pointer selection, dismisses cleanly and keeps edits on reselect', async () => {
  const p = await load()
  await click(p, '.network:nth-child(2)')
  await p.click('Continue with 2 Safes')
  const active = () => p.js("return document.activeElement.ariaLabel")
  const edited = () => p.js("return [...document.querySelectorAll('input[data-owner]')].map(el => el.value)")
  const before = await edited()
  expect(before).toHaveLength(2)
  await p.js("document.querySelector('.reference-select').focus()")
  await keys(p, 'ArrowDown', 40)
  expect(await active()).toContain(`Chain ${SIMPLE_CHAIN_IDS[0]}`)
  await keys(p, 'ArrowDown', 40)
  expect(await active()).toContain('excluded')
  await keys(p, 'End', 35)
  expect(await active()).toContain('1 of 2')
  await keys(p, 'Home', 36)
  expect(await active()).toContain('2 of 2')
  await keys(p, 'ArrowUp', 38)
  expect(await active()).toContain('1 of 2')
  await keys(p, 'Escape', 27)
  expect(await active()).toBe('Reference Safe')
  expect(await edited()).toEqual(before)
  await keys(p, 'Enter', 13)
  await keys(p, 'Enter', 13)
  expect(await edited()).toEqual(before)
  expect(await p.js("return document.querySelector('.undo-reference') === null")).toBe(true)
  await keys(p, ' ', 32)
  expect(await p.js("return document.querySelector('.reference-select').ariaExpanded")).toBe('true')
  await keys(p, 'Tab', 9)
  expect(await active()).toBe('Threshold')
  expect(await p.js("return document.querySelector('.reference-select').ariaExpanded")).toBe('false')
  const pointer = async (selector: string) => {
    const pos = await p.js(`const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }`)
    for (const type of ['mousePressed', 'mouseReleased']) await p.cdp('Input.dispatchMouseEvent', { type, ...pos, button: 'left', clickCount: 1 })
  }
  await pointer('.reference-select')
  expect(await p.js("return document.querySelector('.reference-select').ariaExpanded")).toBe('true')
  await pointer('h1')
  expect(await p.js("return document.querySelector('#reference-options').hidden")).toBe(true)
  await pointer('.reference-select')
  await pointer('#reference-options [role=option]:last-child')
  expect(await active()).toBe('Reference Safe')
  expect(await p.js("return document.querySelector('select[aria-label=Threshold]').value")).toBe('1')
  expect(await edited()).toHaveLength(0)
}, 30_000)

ui('Undo reference restores the draft without a success banner and expires on the next owner or threshold edit', async () => {
  const p = await load()
  await p.click('Continue with 3 Safes')
  const threshold = (n: number) => p.js(`const el = document.querySelector('select[aria-label=Threshold]'); el.value = '${n}'; el.dispatchEvent(new Event('change'))`)
  const choose = async (i: number) => {
    await click(p, '.reference-select')
    await click(p, `#reference-options [role=option]:nth-child(${i})`)
  }
  const draft = () => p.js(`return [document.querySelector('select[aria-label=Threshold]').value, ...Array.from(document.querySelectorAll('[data-owner]'), el => el.value)]`)
  const undo = () => p.js("return !!document.querySelector('.reference .undo-reference')")
  await click(p, '[data-swap="0"]')
  await p.type('[data-owner="0"]', ACCOUNTS[4].address)
  await threshold(3)
  const edited = await draft()
  expect(edited.slice(0, 2)).toEqual(['3', ACCOUNTS[4].address])
  await choose(3)
  expect(await draft()).toEqual(['1'])
  expect(await p.text()).not.toContain('Owners and threshold updated')
  expect(await undo()).toBe(true)
  await p.click('Undo reference change')
  expect(await draft()).toEqual(edited)
  expect(await p.js("return document.activeElement.ariaLabel")).toBe('Reference Safe')
  expect(await undo()).toBe(false)
  await choose(3)
  await threshold(2)
  expect(await undo()).toBe(false)
  await choose(1)
  expect(await undo()).toBe(true)
  await p.click('Add owner')
  expect(await undo()).toBe(false)
}, 30_000)

ui('The reference compares owner sets before thresholds, breaks ties in display order and respects an override', async () => {
  const p = await load()
  const [first, second, third] = SIMPLE_CHAIN_IDS
  // The first two chains share a threshold. Only the last two share the same owners, in opposite order.
  const owners = [[0, 2], [0, 1], [1, 0]].map(row => encodeAbiParameters([{ type: 'address[]' }], [row.map(i => ACCOUNTS[i].address)]))
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const send = window.fetch
    window.fetch = (url, init) => {
      const req = init?.body && JSON.parse(init.body)
      if (req?.method === 'eth_call' && req.params[0].data === '${toFunctionSelector('getOwners()')}') {
        const i = ${JSON.stringify(SIMPLE_CHAIN_IDS.map(id => sb.rpc[id]))}.findIndex(rpc => String(url).startsWith(rpc))
        return Promise.resolve(Response.json({ jsonrpc: '2.0', id: req.id, result: ${JSON.stringify(owners)}[i] }))
      }
      return send(url, init)
    }` })
  const discover = async (excluded: number[]) => {
    const draft = { safes: [sb.team], signing: 'service', excluded: excluded.map(id => `${id}:${sb.team}`) }
    await p.js(`localStorage.setItem('safesync:draft', JSON.stringify(${JSON.stringify(draft)}))`)
    await p.go(app)
    await p.until(p.button(`Continue with ${3 - excluded.length} Safes`), 'fresh discovery')
  }
  const saved = () => p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")
  const reason = () => p.js("return document.querySelector('.reference-reason')?.textContent")
  await discover([third])
  expect((await saved()).startedFrom).toBe(`${first}:${sb.team}`) // tied owner sets
  expect(await reason()).toContain(`Owner sets tie. Chain ${first} has the first set listed.`)
  await discover([])
  expect((await saved()).startedFrom).toBe(`${second}:${sb.team}`) // tied thresholds within the common set
  const explanation = await reason()
  expect(explanation).toContain('2 of 3 selected Safes share these owners.')
  expect(explanation).toContain(`Thresholds tie, so the first match is Chain ${second}.`)
  await click(p, '.network:nth-child(2)')
  expect((await saved()).startedFrom).toBe(`${second}:${sb.team}`)
  expect(await reason()).toContain('keeps its original reference')
  await click(p, '.network:nth-child(2)')
  await p.click('Continue with 3 Safes')
  expect(await reason()).toBe(explanation)
  await click(p, '.reference-select')
  await click(p, '#reference-options [role=option]:nth-child(3)')
  expect(await reason()).toBeUndefined()
  await p.click('← Back')
  await p.until("document.querySelector('.comparison')", 'comparison with the chosen Safe')
  expect((await saved()).startedFrom).toBe(`${third}:${sb.team}`)
  expect(await reason()).toBeUndefined()
}, 30_000)

ui('discovery saves the group together and picks the first entered Safe on a tie, even if it finishes last', async () => {
  const p = await load(), first = '0x1234' + '5'.repeat(32) + '6789'
  // First and last collide when abbreviated.
  const safes = [first, sb.team, '0x1234' + '6'.repeat(32) + '6789']
  await p.js(`localStorage.setItem('safesync:draft', JSON.stringify({ safes: ${JSON.stringify(safes)}, signing: 'service' }))`)
  // Give all three addresses the sandbox Safe's state. Hold the first until the others are on screen.
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const send = window.fetch, save = Storage.prototype.setItem
    const waiting = new Promise(resolve => window.releaseFirst = resolve)
    window.draftWrites = 0
    Storage.prototype.setItem = function(k, v) { if (k === 'safesync:draft') window.draftWrites++; return save.call(this, k, v) }
    window.fetch = async (url, init) => {
      if (!init?.body) return send(url, init)
      const request = JSON.parse(init.body)
      if (request.method === 'eth_getCode') {
        if (request.params[0].toLowerCase() === '${first.toLowerCase()}') await waiting
        request.params[0] = '${sb.team}'
      } else if (request.method === 'eth_call') request.params[0].to = '${sb.team}'
      return send(url, { ...init, body: JSON.stringify(request) })
    }` })
  await p.go(app)
  await p.until("document.querySelectorAll('.network.on').length === 6", 'the other two Safes')
  expect(await p.js("return JSON.parse(localStorage.getItem('safesync:draft')).startedFrom")).toBe('')
  await p.js('window.releaseFirst()')
  await p.until(p.button('Continue with 9 Safes'), 'all three Safes')
  const saved = await p.js("return JSON.parse(localStorage.getItem('safesync:draft'))")
  expect(saved.startedFrom).toBe(`${SIMPLE_CHAIN_IDS[0]}:${first}`)
  expect(saved.threshold).toBe(2)
  expect(await p.js('return window.draftWrites')).toBeLessThanOrEqual(2)
  await p.click('Continue with 9 Safes')
  for (const width of [320, 561, 1280]) {
    await resize(p, width)
    await click(p, '.reference-select')
    const options = await p.js(`
      const menu = document.querySelector('#reference-options')
      const r = menu.getBoundingClientRect()
      if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight || menu.scrollHeight <= menu.clientHeight || menu.scrollWidth > menu.clientWidth) return false
      return [...menu.querySelectorAll('[role=option]')].map(o => [o.ariaSelected, !!o.querySelector('.logo'), o.querySelector('.mono').innerText])
    `)
    expect(options).toEqual(safes.flatMap((safe, i) => SIMPLE_CHAIN_IDS.map((_, j) => [String(!i && !j), true, safe === sb.team ? short(safe) : safe])))
    await keys(p, 'End', 35)
    expect(await p.js("return document.activeElement.getBoundingClientRect().bottom <= document.querySelector('#reference-options').getBoundingClientRect().bottom")).toBe(true)
    await keys(p, 'Escape', 27)
  }
  await p.click('← Back')
  await p.until(p.button('Continue with 9 Safes'), 'original selection')
  await p.type('[data-address="2"]', 'eth:' + first.toLowerCase())
  expect(await p.text()).toContain('This address is already listed.')
  expect(await p.js("return document.querySelector('.footer .primary').disabled")).toBe(true)
}, 30_000)

ui('Settings remembers appearance, conceals the key and reveals a failed endpoint even after filtering', async () => {
  const p = await load()
  await resize(p, 360)
  await p.click('Settings')
  await p.click('Dark')
  expect(await p.js('return document.documentElement.dataset.theme')).toBe('dark')
  await p.type('#safe-key', 'local-fixture')
  expect(await p.js("return document.querySelector('#safe-key').type")).toBe('password')
  await p.click('Show API key')
  expect(await p.js("return document.querySelector('#safe-key').type")).toBe('text')
  await click(p, '.chain-toggle')
  const field = `rpc-${SIMPLE_CHAIN_IDS[0]}`
  await p.js(`document.getElementById('${field}').focus()`)
  await p.type(`#${field}`, sb.rpc[SIMPLE_CHAIN_IDS[1]])
  await keys(p, 'Enter', 13)
  await p.until("document.querySelector('.endpoint-status .bad')", 'wrong network refused')
  await p.type('#chain-search', String(SIMPLE_CHAIN_IDS[2]))
  expect(await p.js("return document.querySelectorAll('.chain-toggle').length")).toBe(1)
  await p.click('Close settings')
  await p.until(`document.activeElement.id === '${field}'`, 'failed field focused again')
  await p.click('Discard')
  expect(await p.js(`return document.getElementById('${field}').value`)).toBe(sb.rpc[SIMPLE_CHAIN_IDS[0]])
  await p.js("document.querySelector('#chain-search').focus()")
  await p.type('#chain-search', String(SIMPLE_CHAIN_IDS[0]))
  await keys(p, 'Escape', 27)
  expect(await p.js("return document.querySelector('#chain-search').value")).toBe('')
  await keys(p, 'Escape', 27)
  await p.until(`document.activeElement.getAttribute('aria-label') === 'Settings'`, 'focus back on the gear')
  await p.go(app)
  expect(await p.js('return document.documentElement.dataset.theme')).toBe('dark')
  await p.click('Settings')
  expect(await p.js("return document.querySelector('#safe-key').type")).toBe('password')
  await p.click('System')
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
  await p.until("document.documentElement.dataset.theme === 'light'", 'the current system theme')
}, 30_000)

ui('The header stays aligned when an executed batch moves Connect out of the card', async () => {
  const p = await chrome.page()
  // Hold the chain read until the header has painted without a wallet.
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const send = window.fetch, ready = new Promise(resolve => window.resumeReads = resolve)
    window.fetch = (...args) => ready.then(() => send(...args))
  ` })
  await p.go(executedLink)
  await p.until("document.querySelector('.sticky .connect') && !document.querySelector('header .wallet')", 'Connect in the signing card')
  expect(await p.js(`
    const link = document.querySelector('header a[aria-label*="GitHub"]')
    return [link.href, link.target, link.relList.contains('noreferrer'), link.relList.contains('noopener')]
  `)).toEqual(['https://github.com/wavey0x/safe-sync', '_blank', true, true])
  const measure = async () => {
    const anchors = [], walletWidths = []
    for (const width of [320, 359, 360, 375, 390, 399, 400, 480, 481, 680, 681, 720, 721, 1280]) {
      await resize(p, width)
      const result = await p.js(`
        await document.fonts.ready
        const box = sel => document.querySelector(sel)?.getBoundingClientRect(), mid = r => r.x + r.width / 2
        const brand = box('.brand'), repo = box('header a.icon-btn'), gear = box('[aria-label="Settings"]')
        const wallet = box('header .wallet > button'), issues = []
        if (Math.abs(brand.left - box('.flow-stages, .executed').left) > 1 || Math.abs(mid(gear) - mid(box('.verify-toggle'))) > 1) issues.push('card alignment')
        if (repo.width !== gear.width || repo.height !== gear.height || repo.top !== gear.top) issues.push('icon alignment')
        if (innerWidth <= 680 && (repo.width < 44 || repo.height < 44 || wallet?.height < 44)) issues.push('touch targets')
        if (brand.right > (wallet ?? repo).left || wallet?.right > repo.left || repo.right > gear.left || gear.right >= innerWidth) issues.push('overlap')
        return { issues, anchors: [brand.x, brand.width, repo.x, gear.x, gear.y], wallet: wallet?.width }
      `)
      expect({ width, issues: result.issues }).toEqual({ width, issues: [] })
      anchors.push(result.anchors)
      walletWidths.push(result.wallet)
    }
    return { anchors, walletWidths }
  }
  const loading = await measure()
  await p.js('window.resumeReads()')
  await p.until("document.querySelector('.executed') && document.querySelector('header .connect')", 'the completed batch')
  const executed = await measure()
  expect(executed.anchors).toEqual(loading.anchors)
  expect(await p.js(`
    const style = sel => getComputedStyle(document.querySelector(sel))
    const edges = style('.batch')
    return edges.borderTopWidth !== '0px' && edges.borderTopColor === edges.borderBottomColor && edges.borderTopColor !== style('.checklist').borderTopColor
  `)).toBe(true)
  await p.click('Connect wallet')
  await p.until("document.querySelector('header .account')", 'connected wallet')
  expect(await measure()).toEqual(executed)
}, 30_000)

ui('The guide and wallet menu work by keyboard and restore focus on dismissal', async () => {
  const p = await load()
  await p.click('Continue with 3 Safes')
  await p.click('Build transaction')
  await p.js("document.querySelector('.payload-label .info').focus()")
  await keys(p, 'Tab', 9)
  expect(await p.js("return document.activeElement.matches('.tip a')")).toBe(true)
  await keys(p, 'Tab', 9)
  expect(await p.js(`return [document.activeElement.getAttribute('href'), document.querySelector('head link[rel="alternate"]').getAttribute('href')]`))
    .toEqual(['/llms.txt', '/llms.txt'])
  await keys(p, 'Escape', 27)
  expect(await p.js("return document.activeElement.matches('.payload-label .info') && !document.querySelector('.tip.on')")).toBe(true)
  await p.click('Connect wallet')
  await p.until("document.querySelector('header .account')", 'connected wallet')
  await click(p, 'header .account')
  expect(await p.js("return document.activeElement.matches('[role=menuitem].copy-account')")).toBe(true)
  expect(await p.js("return document.activeElement.textContent.trim()")).toBe(ACCOUNTS[1].address)
  expect(await p.js("return document.activeElement.hasAttribute('data-tip')")).toBe(false)
  await keys(p, 'Enter', 13)
  expect(await p.js('return window.__copied?.toLowerCase()')).toBe(ACCOUNTS[1].address.toLowerCase())
  expect(await p.js("return document.activeElement.matches('.copy-account.ok') && !document.querySelector('.tip.on')")).toBe(true)
  await keys(p, 'ArrowDown', 40)
  expect(await p.js('return document.activeElement.textContent.trim()')).toBe('Disconnect')
  await keys(p, 'Home', 36)
  expect(await p.js("return document.activeElement.matches('.copy-account')")).toBe(true)
  await keys(p, 'Escape', 27)
  expect(await p.js("return document.activeElement.matches('header .account') && !document.querySelector('.menu')")).toBe(true)
}, 30_000)

async function checkTable(p: Page, signing: boolean, shared = true) {
  for (const width of [320, 375, 390, 680, 681, 861, 920, 921, 1280]) {
    await resize(p, width)
    const issues = await p.js(`
      await document.fonts.ready
      const rows = [...document.querySelectorAll('table.transactions tbody tr:not(.details)')]
      const issues = []
      const bounds = (row, selector) => row.querySelector(selector).getBoundingClientRect()
      const middle = r => r.y + r.height / 2
      const align = (selector, edge) => {
        const positions = rows.map(row => bounds(row, selector)[edge])
        if (Math.max(...positions) - Math.min(...positions) > 1) issues.push(selector + ' not aligned')
      }
      if (rows.length !== 3) issues.push('missing rows')
      const mobile = innerWidth <= 680
      align('.chain-name', 'left')
      const common = document.querySelectorAll('.call-sources .tap')
      if (${shared}) {
        if (common.length !== 1 || common[0].textContent !== '${sb.team}' || rows.some(row => row.querySelector('.safe-cell'))) issues.push('shared Safe')
      } else {
        if (common.length !== 3 || rows.some(row => !row.querySelector('.safe-cell'))) issues.push('distinct Safes')
        align('.safe-cell .addr .mono', 'left')
      }
      align('.nonce, .pick-nonce', mobile ? 'right' : 'left')
      align('.disclose', 'right')
      if (${signing}) {
        align('.count', mobile && !${shared} ? 'right' : 'left')
        if (document.querySelector('.review-cell, .review-col, .has-review') ||
            rows.some(row => row.cells.length !== (${shared} ? 5 : 6))) issues.push('extra signing column')
      }
      for (const row of rows) {
        if (Math.abs(middle(bounds(row, '.chain-name')) - middle(bounds(row, '.nonce, .pick-nonce'))) > 1) issues.push('nonce wrapped')
        if (row.cells.length !== document.querySelectorAll('.transactions th').length) issues.push('column count mismatch')
        if (${shared}) continue
        const address = bounds(row, '.safe-cell .addr .mono'), copy = bounds(row, '.safe-cell .copy')
        if (Math.abs(middle(address) - middle(copy)) > 1) issues.push('copy wrapped')
        const status = row.querySelector('.grow-cell')?.getBoundingClientRect()
        if (status && copy.right > status.left && copy.bottom > status.top && copy.top < status.bottom) issues.push('status overlaps copy')
        if (!mobile && copy.right > bounds(row, '.nonce-cell').left) issues.push('copy overlaps nonce')
      }
      if (document.documentElement.scrollWidth > document.documentElement.clientWidth) issues.push('page overflows')
      return issues
    `)
    expect({ width, issues }).toEqual({ width, issues: [] })
  }
}

ui('Signing rows keep different Safe addresses and copy controls aligned', async () => {
  const p = await chrome.page()
  // Reuse the local Safe's state for each of the three distinct addresses.
  await p.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    const send = window.fetch
    window.fetch = (url, init) => {
      if (!init?.body) return send(url, init)
      const request = JSON.parse(init.body)
      if (request.method === 'eth_getCode') request.params[0] = '${sb.team}'
      else if (request.method === 'eth_call') request.params[0].to = '${sb.team}'
      return send(url, { ...init, body: JSON.stringify(request) })
    }` })
  const txs: Tx[] = SIMPLE_CHAIN_IDS.map((chainId, i) => ({
    chainId, safe: ACCOUNTS[i + 3].address, nonce: i === 2 ? 1 : 0, to: sb.team, value: '0', data: '0x', operation: 0,
  }))
  await p.go(app + '#' + await encodeBatch({ title: '', created: Date.now(), txs, labels: {}, src: null, signing: 'link' }))
  await p.until("document.querySelectorAll('.transactions .count').length === 3", 'all signature counts', 3500)
  expect(await p.js(`return [...document.querySelectorAll('.change .target-safe')].map(el =>
    [el.querySelector('.tap').textContent, el.nextElementSibling.querySelector('.chip').dataset.tip])`))
    .toEqual(txs.map(t => [t.safe, `Chain ${t.chainId}`]))
  await checkTable(p, true, false)
  txs[1].data = '0x12'
  await p.go(app + '#' + await encodeBatch({ title: '', created: Date.now(), txs, labels: {}, src: null, signing: 'link' }))
  await p.until("document.querySelector('.transactions .grow-cell .warn') && document.querySelectorAll('.transactions .count').length === 3", 'a single unresolved call', 5000)
  expect(await p.js("return [...document.querySelectorAll('.transactions .grow-cell')].map(td => td.querySelector('.warn')?.textContent ?? '')"))
    .toEqual(['', '1 unverified', ''])
  await checkTable(p, true, false)
  await click(p, '.transactions .disclose')
  expect(await p.js("return document.querySelector('.details td').colSpan")).toBe(6)
}, 30_000)

ui('Review and signing keep columns aligned, and blocked clipboard access leaves the same link selected', async () => {
  const p = await load()
  await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
  await p.click('Continue with 3 Safes')
  await p.click('Review 3 Safes')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'the signing link')
  expect(await p.js("return document.querySelector('.summary').innerText")).toContain('All simulated')
  await click(p, '.summary .transactions-jump')
  expect(await p.js("return document.activeElement.matches('table#transactions-heading')")).toBe(true)
  expect(await p.js("return document.querySelectorAll('.transactions .grow-cell').length")).toBe(0)
  expect(await p.js("return [...document.querySelectorAll('.prepared')].map(el => el.dataset.tip)"))
    .toEqual(Array(3).fill(expect.stringContaining('Estimated gas')))
  await checkTable(p, false)
  await resize(p, 320)
  const href = await p.js("return document.querySelector('.share-review a').href")
  await click(p, '.transactions .disclose')
  expect(await p.js("return document.querySelector('.transactions .details').innerText")).toMatch(/Passed · Estimated gas [\d,]+/)
  expect(await p.js("return document.querySelector('.transactions .details td').colSpan")).toBe(4)
  await p.js("scrollTo(0, 0); navigator.clipboard.writeText = async () => { throw new DOMException('blocked') }")
  await p.click('Copy signing link')
  await p.until(`document.activeElement.matches('input[aria-label="Signing link"]')`, 'manual copy')
  expect(await p.js('const el = document.activeElement; return el.value.slice(el.selectionStart, el.selectionEnd)')).toBe(href)
  expect(await p.js(`
    const rect = document.activeElement.getBoundingClientRect()
    return rect.top >= 0 && rect.bottom <= document.querySelector('.footer').getBoundingClientRect().top
  `)).toBe(true)
  await click(p, '.share-review a')
  await p.until("document.querySelectorAll('.transactions .count').length === 3", 'all signature counts', 3500)
  expect(await p.js('return [location.href, scrollY]')).toEqual([href, 0])
  await checkTable(p, true)
}, 30_000)

async function failSecondSimulation(p: Page) {
  await p.js(`
    const send = window.fetch
    window.restoreSimulation = () => { window.fetch = send }
    window.fetch = (url, init) => {
      if (String(url).startsWith('${sb.rpc[SIMPLE_CHAIN_IDS[1]]}') && init?.body) {
        const request = JSON.parse(init.body)
        if (request.method === 'eth_call' && request.params[0].data.startsWith('${toFunctionSelector('simulateAndRevert(address,bytes)')}')) {
          return Promise.resolve(Response.json({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Simulation unavailable' } }))
        }
      }
      return send(url, init)
    }`)
}

ui('Review counts only successful simulations and keeps the unavailable one visible', async () => {
  const p = await load()
  await p.click('Continue with 3 Safes')
  await failSecondSimulation(p)
  await p.click('Review 3 Safes')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'the partial simulation result')
  const summary = await p.js("return document.querySelector('.summary').innerText")
  expect(summary).toContain('2 simulated')
  expect(summary).not.toContain('All simulated')
  expect(await p.js("return [...document.querySelectorAll('.transactions .grow-cell .warn')].map(el => el.textContent)"))
    .toEqual([expect.stringContaining('Could not simulate')])
  await checkTable(p, false)
}, 30_000)

ui('Signing keeps simulation exceptions beside the affected Safe until a successful retry', async () => {
  const txs: Tx[] = SIMPLE_CHAIN_IDS.map((chainId, i) => ({
    chainId, safe: sb.team, nonce: i === 2 ? 1 : 0, to: sb.team, value: '0', data: '0x', operation: 0,
  }))
  const p = await chrome.page()
  await p.go(app + '#' + await encodeBatch({ title: '', created: Date.now(), txs, labels: {}, src: null, signing: 'link' }))
  await p.until("document.querySelectorAll('.transactions .count').length === 3", 'the three Safe rows', 5000)
  await failSecondSimulation(p)
  await p.click('Simulate')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.simulate')?.textContent.trim() === '2/3 passed'", 'the mixed preview', 5000)
  const warnings = () => p.js("return [...document.querySelectorAll('.transactions .grow-cell')].map(td => td.querySelector('.warn')?.textContent.trim() ?? '')")
  expect(await warnings()).toEqual(['', 'Simulation unavailable', ''])
  expect(await p.js("return !!document.querySelector('.transactions .details')")).toBe(false)
  await checkTable(p, true)
  await p.js('window.restoreSimulation()')
  await p.click('Simulate again')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.simulate.good')", 'the successful retry', 5000)
  expect(await warnings()).toEqual(['', '', ''])
  expect(await p.js("return [...document.querySelectorAll('.transactions .grow-cell')].map(td => td.innerText.trim())"))
    .toEqual(['0/2', '0/2', '0/1'])
  await click(p, '.transactions .disclose')
  expect(await p.js("return document.querySelector('.details td').colSpan")).toBe(5)
  expect(await p.js("return document.querySelector('.details .kv').innerText")).toContain('Passed')
}, 30_000)

async function queueForReview(txs: Tx[]) {
  const signer = ACCOUNTS[0], original = { ...service.config }
  Object.assign(service.config, { service: sb.settings.service, gapMs: 0 })
  try {
    for (const tx of txs) {
      const typed = JSON.parse(walletTypedData(tx)); delete typed.types.EIP712Domain
      await service.submit(tx, safeTxHash(tx), signer.address, normalizeSig(await signer.signTypedData(typed)), false)
    }
  } finally { Object.assign(service.config, original) }
}

ui('A private batch takes a later nonce typed in Review, never one the Safe has used, and keeps it on the way back', async () => {
  const p = await load()
  await p.click('Continue with 3 Safes')
  await p.click('Review 3 Safes')
  await p.confirmRpc('Simulate')
  const nonces = async () => {
    await p.until("document.querySelector('.share-review a')", 'a link for the current nonces', 5000)
    const { txs } = await decodeBatch(await p.js("return document.querySelector('.share-review a').hash.slice(1)"))
    return SIMPLE_CHAIN_IDS.slice(0, 3).map(chainId => txs.find(tx => tx.chainId === chainId)!.nonce)
  }
  const field = (i: number) => `document.querySelectorAll('.pick-nonce input')[${i}]`
  const enter = async (i: number, text: string) => {
    await p.js(`${field(i)}.focus(); ${field(i)}.select()`)
    await p.cdp('Input.insertText', { text })
    await keys(p, 'Enter', 13)
  }
  const [first, second, third] = await nonces()
  expect(third).toBeGreaterThan(0)
  await checkTable(p, false)
  await enter(0, String(first + 12))
  expect(await nonces()).toEqual([first + 12, second, third])
  expect(await p.js(`return ${field(0)}.closest('label').dataset.tip`)).toBe(`Nonce ${first} must execute first`)
  await checkTable(p, false)
  // A used nonce or anything but a number puts back the one in use, and the link stays as it was.
  for (const text of [String(third - 1), 'x', '1.5', '']) {
    await enter(2, text)
    expect(await p.js(`return ${field(2)}.value`)).toBe(String(third))
  }
  expect(await nonces()).toEqual([first + 12, second, third])
  await p.click('← Back')
  await p.click('Review 3 Safes')
  expect(await nonces()).toEqual([first + 12, second, third])
  await enter(0, String(first))
  expect(await nonces()).toEqual([first, second, third])
}, 60_000)

ui('The queue stays aligned and selecting a replacement updates the exact link Review opens', async () => {
  const chainId = SIMPLE_CHAIN_IDS[0]
  await queueForReview([{ chainId, safe: sb.team, nonce: 0, to: sb.team, value: '0', data: '0x', operation: 0 }])
  const p = await load()
  await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
  await p.click('Continue with 3 Safes')
  await p.click('Safe API')
  await p.click('Review 3 Safes')
  await p.confirmRpc('Simulate')
  const nonce = async () => {
    await p.until("document.querySelector('.share-review a')", 'a link for the current nonce', 5000)
    const batch = await decodeBatch(await p.js("return document.querySelector('.share-review a').hash.slice(1)"))
    return batch.txs.find(tx => tx.chainId === chainId)?.nonce
  }
  expect(await nonce()).toBe(1)
  // The custom local network has no explorer. A blank link here would navigate back to the start.
  expect(await p.js("return !!document.querySelector('.queue') && !document.querySelector('.queue a')")).toBe(true)
  expect(await p.js("return [...document.querySelectorAll('.queued-call span')].map(s => s.textContent)")).toEqual(['0x', short(sb.team), '0 wei'])
  await checkTable(p, false)
  await resize(p, 320)
  await p.js("const s = document.querySelector('.pick-nonce select'); s.focus(); s.selectedIndex = 1; s.dispatchEvent(new Event('change'))")
  expect(await nonce()).toBe(0)
  expect(await p.js("return document.activeElement.matches('.pick-nonce.warn select') && !!document.querySelector('.queue .out')")).toBe(true)
  await p.js("const s = document.activeElement; s.selectedIndex = 0; s.dispatchEvent(new Event('change'))")
  expect(await nonce()).toBe(1)
  expect(await p.js("return document.documentElement.scrollWidth - document.documentElement.clientWidth")).toBe(0)
}, 30_000)

ui('Bulk replacement matches the whole queued payload and leaves ambiguous nonces to the individual menus', async () => {
  const [one, two, three] = SIMPLE_CHAIN_IDS, to = ACCOUNTS[3].address
  const tx: Tx = { chainId: one, safe: sb.team, nonce: 1, to, value: '7', data: '0xabcdef0101', operation: 0 }
  const txs: Tx[] = [
    tx, { ...tx, chainId: two, nonce: 2 }, // The only shared unambiguous payload.
    { ...tx, chainId: three, data: '0xabcdef0102' }, // Same selector and target, different arguments.
    { ...tx, chainId: three, nonce: 2, value: '8' },
    { ...tx, chainId: three, nonce: 3, to: ACCOUNTS[4].address },
    { ...tx, nonce: 3, data: '0x11' }, { ...tx, nonce: 4, data: '0x11' }, { ...tx, chainId: two, nonce: 3, data: '0x11' },
    { ...tx, nonce: 5, data: '0x22' }, { ...tx, nonce: 5, data: '0x33' }, { ...tx, chainId: two, nonce: 4, data: '0x22' },
  ]
  try {
    await queueForReview(txs)
    const p = await load()
    await p.click('Continue with 3 Safes')
    await p.click('Safe API')
    await p.click('Review 3 Safes')
    await p.confirmRpc('Simulate')
    const nonces = async () => {
      await p.until("document.querySelector('.share-review a')", 'the complete batch')
      const batch = await decodeBatch(await p.js("return document.querySelector('.share-review a').hash.slice(1)"))
      return SIMPLE_CHAIN_IDS.map(id => batch.txs.find(tx => tx.chainId === id)?.nonce)
    }
    expect(await nonces()).toEqual([6, 5, 4])
    expect(await p.js("return [...document.querySelectorAll('.queue-bar b')].map(b => b.textContent)")).toEqual([`0xabcdef01 · ${short(to)} · 7 wei`])
    expect(await p.js("return document.querySelector('.queue-bar').innerText")).toContain('2 Safes')
    expect(await p.js("return [...document.querySelectorAll('.pick-nonce option')].some(o => o.textContent.includes('8 wei'))")).toBe(true)
    await checkTable(p, false)
    await p.click('Replace')
    expect(await nonces()).toEqual([1, 2, 4])
    expect(await p.js("return document.querySelectorAll('.queue .out').length")).toBe(2)
    await p.click('Keep')
    expect(await nonces()).toEqual([6, 5, 4])
  } finally {
    for (const tx of txs) sb.service.txs.delete(safeTxHash(tx))
  }
}, 30_000)

ui('Extra Safes have one removal action and fully readable addresses at phone widths', async () => {
  const p = await load()
  await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
  await resize(p, 320)
  await p.click('Another address')
  expect(await p.js('return document.activeElement.dataset.address')).toBe('1')
  await p.type('[data-address="1"]', sb.team)
  await p.js('document.activeElement.blur(); await document.fonts.ready')
  expect(await p.text()).toContain('This address is already listed.')
  expect(await p.js("return document.querySelectorAll('[aria-label=\"Clear address\"]').length")).toBe(1)
  for (const width of [320, 340, 390, 460, 461, 720, 1024]) {
    await resize(p, width)
    expect(await p.js(`
      const fields = [...document.querySelectorAll('.safe-input .readout')]
      return fields.length === 2 && fields.every(el => el.scrollWidth <= el.clientWidth + 1 &&
        el.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight) * 2) + 8)
    `)).toBe(true)
  }
  await p.click('Remove this address')
  expect(await p.js('return document.activeElement.dataset.address')).toBe('0')
  expect(await p.js("return document.querySelectorAll('.safe-input').length")).toBe(1)
  expect(await p.text()).not.toContain('This address is already listed.')
}, 30_000)

// Supply a File to the next native picker without opening an OS dialog in headless Chrome.
async function pickFile(p: Page, label: string, text: string, json = false) {
  const type = json ? 'application/json' : 'text/plain'
  await p.js(`
    const click = HTMLInputElement.prototype.click
    HTMLInputElement.prototype.click = function () {
      if (this.type !== 'file') return click.call(this)
      HTMLInputElement.prototype.click = click
      window.pickerType = this.accept
      const data = new DataTransfer()
      data.items.add(new File([${JSON.stringify(text)}], '${json ? 'builder.json' : 'safe-sync.txt'}', { type: '${type}' }))
      this.files = data.files
      this.dispatchEvent(new Event('change'))
    }
  `)
  await p.click(label)
  expect(await p.js('return window.pickerType')).toContain(type)
}

// The current step stays above the same two columns. Copy never needs a wallet.
async function phoneFlow(p: Page, labels: string[], current: string) {
  await p.until(`document.querySelector('.flow-stages [aria-current] .step-label')?.textContent === ${JSON.stringify(current)}`, current)
  const stages = current === 'Connect' ? 'Connect,Sign,Share' : current === 'Sign' ? 'Connected,Sign,Share' : 'Connected,Signed,Share'
  return p.js(`
    await document.fonts.ready
    const issues = []
    const box = el => el.getBoundingClientRect()
    const mid = r => (r.left + r.right) / 2
    const steps = [...document.querySelectorAll('.flow-stages .step-label')], tools = box(document.querySelector('.batch-tools'))
    const buttons = [...document.querySelectorAll('.flow-buttons button')]
    const panel = box(document.querySelector('.flow-buttons'))
    const rects = buttons.map(box)
    if (steps.map(el => el.innerText).join() !== ${JSON.stringify(stages)}) issues.push('steps')
    if (buttons.map(el => el.innerText).join() !== ${JSON.stringify(labels.join())}) issues.push('actions')
    if (document.querySelectorAll('.wallet').length !== 1 || !document.querySelector('${current === 'Connect' ? '.workflow .connect' : 'header .account .avatar'}')) issues.push('wallet')
    if (steps.filter(el => box(el).width > 1).map(el => el.innerText).join() !== ${JSON.stringify(current)}) issues.push('more than the current step named')
    const list = box(document.querySelector('.flow-stages'))
    if (Math.abs(list.top + list.height / 2 - tools.top - tools.height / 2) > 1 || box(document.querySelector('.flow-stages li:last-child')).right > tools.left) issues.push('steps and tools')
    if (Math.max(list.bottom, tools.bottom) > panel.top) issues.push('labels overlap actions')
    if (rects.some(r => r.top !== panel.top || r.height !== 44 || Math.abs(r.width - rects[0].width) > 1)) issues.push('button alignment')
    if (rects[0].left !== panel.left || rects.at(-1).right !== panel.right) issues.push('outer edges')
    for (const b of buttons) {
      const icon = b.querySelector('svg[aria-hidden="true"]')
      if (!icon || !icon.getClientRects().length) { issues.push('missing icon'); continue }
      const r = box(icon), label = document.createRange()
      label.selectNodeContents(b)
      label.setStartAfter(icon)
      const text = label.getBoundingClientRect()
      if (text.left <= r.right || Math.abs((r.left + text.right) / 2 - mid(box(b))) > 1) issues.push('icon and label off center')
      if (Math.abs(r.top + r.height / 2 - text.top - text.height / 2) > 1.5) issues.push('icon and label at different heights')
    }
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth || buttons.some(b => b.scrollWidth > b.clientWidth + 1)) issues.push('overflow')
    return { issues, top: panel.top }
  `)
}

ui('Copy link confirms only a completed write, stays in place and never creates a tooltip', async () => {
  const tx: Tx = { chainId: SIMPLE_CHAIN_IDS[0], safe: sb.team, nonce: 0, to: sb.team, value: '0', data: '0x', operation: 0 }
  const url = app + '#' + await encodeBatch({ title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'onchain' })
  const p = await chrome.page()
  await p.go(url)
  await p.until(p.button('Copy link'), 'the batch copy action')
  const state = async () => p.js(`
    await document.fonts.ready
    const b = document.querySelector('.batch-copy')
    b.focus()
    b.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    const r = b.getBoundingClientRect()
    return { label: b.innerText, hover: !!document.querySelector('.tip.on, .batch-copy[data-tip], .batch-copy[title]'),
      box: [r.x, r.y, r.width, r.height] }
  `)
  await resize(p, 1280)
  // The method and its ⓘ are one button, with the ⓘ under Settings whether or not the method fits beside it.
  for (const [width, name] of [[1280, 'On-chain'], [681, 'On-chain'], [320, '']] as const) {
    await resize(p, width)
    expect(await p.js(`
      const centre = s => { const r = document.querySelector(s).getBoundingClientRect(); return r.left + r.width / 2 }
      const b = document.querySelector('.verify-toggle')
      return [b.innerText.trim(), b.ariaLabel, Math.abs(centre('.verify-toggle svg') - centre('[aria-label="Settings"] svg')) <= 1]
    `)).toEqual([name, 'On-chain details', true])
  }
  await resize(p, 1280)
  const start = await state()
  expect(start).toMatchObject({ label: 'Copy link', hover: false })
  await p.js(`navigator.clipboard.writeText = t => new Promise(resolve => { window.finish = () => { window.__copied = t; resolve() } })
    document.activeElement.click()`)
  expect(await state()).toEqual(start)
  await p.js('window.finish()')
  expect(await p.copied()).toBe(url)
  expect(await p.js("return document.activeElement.matches('.batch-copy')")).toBe(true)
  expect(await state()).toEqual({ ...start, label: 'Copied!' })
  expect(await p.js("return getComputedStyle(document.querySelector('.copy-confirm path')).animationName")).toContain('draw')
  // A second permission prompt must not inherit a successful confirmation from the first write.
  await p.js('document.activeElement.click()')
  expect(await state()).toEqual(start)
  await p.js('window.finish()')
  expect(await p.copied()).toBe(url)
  expect(await state()).toEqual({ ...start, label: 'Copied!' })
  await p.until("document.querySelector('.batch-copy').innerText === 'Copy link'", 'the label to reset', 3000)
  expect(await state()).toEqual(start)
  await resize(p, 320)
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  const mobile = await state()
  await p.js(`const b = document.activeElement
    b.click(); window.stale = window.finish
    navigator.clipboard.writeText = async () => { throw new DOMException('Clipboard denied') }
    b.click()`)
  await p.until("document.activeElement.matches('.manual-copy')", 'a selected manual fallback')
  expect(await p.js("const el = document.activeElement; return el.value.slice(el.selectionStart, el.selectionEnd)")).toBe(url)
  await p.js('window.stale()')
  expect(await state()).toEqual(mobile)
  await p.js("navigator.clipboard.writeText = async t => { window.__copied = t }; document.activeElement.click()")
  expect(await state()).toEqual({ ...mobile, label: 'Copied!' })
  expect(await p.js(`const path = getComputedStyle(document.querySelector('.copy-confirm path'))
    return [path.animationName, path.strokeDasharray, !!document.querySelector('.manual-copy')]`)).toEqual(['none', 'none', false])
}, 15_000)

ui('Simulate and the call view switch sit beside the Safe on desktops and on a row above it on phones', async () => {
  const tx: Tx = { chainId: SIMPLE_CHAIN_IDS[0], safe: sb.team, nonce: 0, to: ACCOUNTS[4].address, value: '0', data: '0x', operation: 0 }
  const p = await chrome.page()
  await p.go(app + '#' + await encodeBatch({ title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' }))
  await p.until(p.button('Simulate'), 'the signing page controls')
  for (const width of [320, 390, 440, 441, 500, 600, 681, 1080]) {
    await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: width <= 600 })
    await resize(p, width)
    const issues = await p.js(`
      await document.fonts.ready
      const issues = [], box = s => document.querySelector(s).getBoundingClientRect(), mid = r => r.top + r.height / 2
      const action = box('.simulate'), toggle = box('.calls-tools .segs'), calls = box('.review-calls .change')
      const [from, to] = [...document.querySelectorAll('.review-calls .edge')].map(e => e.getBoundingClientRect())
      const [safe, target] = ['.call-sources .tap', '.calls-head .tap'].map(box)
      if (Math.abs(mid(action) - mid(toggle)) > 1.5 || action.right > toggle.left || Math.abs(toggle.right - calls.right) > 1.5) issues.push('controls')
      if (from.left !== calls.left || from.left !== to.left || Math.abs(safe.left - target.left) > 1 || Math.abs(safe.width - target.width) > 1) issues.push('From and To')
      if (safe.bottom > target.top || safe.left < from.left + 40) issues.push('address column')
      if (innerWidth > 680 ? safe.right > action.left || Math.abs(mid(safe) - mid(toggle)) > 1.5 : toggle.bottom > safe.top) issues.push('Safe row')
      return issues
    `)
    expect({ width, issues }).toEqual({ width, issues: [] })
  }
})

ui('Phone actions stay aligned from connect to copy and a recipient can forward without a wallet', async () => {
  const tx: Tx = { chainId: SIMPLE_CHAIN_IDS[0], safe: sb.team, nonce: 0, to: sb.team, value: '0', data: '0x', operation: 0 }
  const link = app + '#' + await encodeBatch({ title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })
  const p = await chrome.page()
  await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
  await resize(p, 390)
  await p.go(link)
  await p.until(p.button('Copy link'), 'a loaded unsigned link')
  const start = await phoneFlow(p, ['Connect', 'Copy link'], 'Connect')
  expect(start.issues).toEqual([])
  expect(await p.js(`
    const header = document.querySelector('.batch'), title = header.querySelector('h1')
    const details = header.querySelector('button[aria-label="Batch details"]')
    return [title.textContent, title.offsetWidth, details.ariaExpanded, header.querySelector('#batch-verification').hidden,
      header.previousElementSibling === null]
  `)).toEqual(['1 call', 1, 'false', true, true])
  await p.js("document.querySelector('.share-action').focus()")
  await keys(p, 'Tab', 9)
  expect(await p.js("return document.activeElement.matches('.verify-toggle')")).toBe(true)
  await keys(p, 'Enter', 13)
  expect(await p.js("return document.querySelector('#batch-verification .method').innerText.trim()")).toBe('Private via URL')
  await keys(p, 'Tab', 9)
  expect(await p.js("return document.activeElement.matches('.fingerprint')")).toBe(true)
  await keys(p, 'Escape', 27)
  expect(await p.js("return document.activeElement.matches('.verify-toggle') && document.querySelector('#batch-verification').hidden")).toBe(true)
  expect(await p.js("return location.href")).toBe(link)
  await p.click('Connect wallet')
  await p.until(p.button('Sign transaction'), 'one transaction to sign')
  expect(await phoneFlow(p, ['Sign', 'Copy link'], 'Sign')).toEqual(start)
  await p.click('Sign transaction')
  await p.confirmRpc('Sign')
  await p.until(p.button('Copy signed link'), 'the updated link')
  expect(await phoneFlow(p, ['Copy signed link'], 'Share')).toEqual(start)
  await p.click('Copy signed link')
  const signed = await p.copied()
  expect(signed).not.toBe(link)
  expect(await p.js("return document.querySelector('.share-action').innerText")).toBe('Copied!')
  const recipient = await chrome.page()
  await resize(recipient, 320)
  await recipient.go(signed)
  await recipient.until("document.querySelector('.flow-buttons .share-action:enabled')", 'the received signature and its steps')
  for (const width of [320, 351, 375, 390, 430, 680]) {
    await resize(recipient, width)
    const { issues } = await phoneFlow(recipient, ['Connect', 'Copy link'], 'Connect')
    expect({ width, issues }).toEqual({ width, issues: [] })
  }
  await resize(recipient, 320)
  await recipient.click('Copy link')
  expect(await recipient.copied()).toBe(signed)
  expect((await phoneFlow(recipient, ['Connect', 'Copied!'], 'Connect')).issues).toEqual([])
  expect(await recipient.js("return document.querySelector('.share-status').textContent")).toBe('Signed link copied')
  expect(await recipient.js("return !!document.querySelector('header .account')")).toBe(false)
  await resize(recipient, 390)
  await recipient.click('1 of 2 signed')
  expect(await recipient.js("return document.querySelectorAll('.signers .signer').length")).toBe(1)
  expect(await recipient.js("return document.querySelector('.signer .tap').dataset.tip")).toBe(ACCOUNTS[1].address)
  expect(await recipient.js("return !!document.querySelector('.transactions .count')")).toBe(false)
  await recipient.click('1 of 2 signed')
  expect(await recipient.js("return document.querySelector('#signers').hidden")).toBe(true)
  await click(recipient, '.identity .nonce')
  await click(recipient, '.identity .chain-name')
  expect(await recipient.js(`
    const nonce = document.querySelector('.identity .nonce'), toggle = document.querySelector('.checklist .disclose')
    return [!!nonce.closest('button, [role=button]'), toggle.ariaLabel, toggle.ariaExpanded, !!document.querySelector('#transaction-fields'),
      toggle.getBoundingClientRect().top >= document.querySelector('.calls').getBoundingClientRect().bottom]
  `)).toEqual([false, 'Transaction details', 'false', false, true])
  await recipient.js("document.querySelector('.checklist .disclose').focus()")
  await keys(recipient, 'Enter', 13)
  expect(await recipient.js(`
    const panel = document.querySelector('#transaction-fields')
    return [document.activeElement.ariaExpanded, !!document.querySelector('.transaction-details .refresh'),
      panel.innerText.includes('${safeTxHash(tx)}'), !!panel.querySelector('.steps'), !!document.querySelector('.checklist .details')]
  `)).toEqual(['true', true, true, false, false])
  // Let focus and resize finish scrolling before the click. Scrolling dismisses tooltips.
  await recipient.js(`const b = document.querySelector('[aria-label="Copy safeTxHash"]')
    b.focus()
    await new Promise(requestAnimationFrame)
    window.write = navigator.clipboard.writeText
    navigator.clipboard.writeText = async () => { throw new DOMException('blocked') }
    b.click()`)
  await recipient.until("document.activeElement.matches('.copy.failed')", 'clipboard failure')
  expect(await recipient.js("return document.querySelector('.tip.on').textContent")).toBe("Couldn't copy")
  await recipient.js("navigator.clipboard.writeText = window.write")
  await recipient.click('Copy safeTxHash')
  expect(await recipient.copied()).toBe(safeTxHash(tx))
  expect(await recipient.js(`const b = document.activeElement
    return [b.matches('.copy.ok'), b.dataset.tip, !!document.querySelector('.tip.on'), document.querySelector('.copy-status').textContent]`))
    .toEqual([true, 'Copy safeTxHash', false, 'Copied!'])
  await recipient.click('Transaction details')
  expect(await recipient.js("return !!document.querySelector('#transaction-fields')")).toBe(false)
  expect(await recipient.js('return location.href')).toBe(signed)
}, 30_000)

ui('Desktop signing keeps one wallet, aligned actions, and one expandable tally from connect through sharing', async () => {
  const tx: Tx = { chainId: SIMPLE_CHAIN_IDS[0], safe: sb.team, nonce: 0, to: sb.team, value: '0', data: '0x', operation: 0 }
  const link = app + '#' + await encodeBatch({ title: '', created: Date.now(), txs: [tx], labels: {}, src: null, signing: 'link' })
  const p = await chrome.page()
  await p.go(link)
  await p.until("document.querySelector('.signature-counts')?.innerText === '0 of 2 signed'", 'the current threshold')
  const check = async (labels: string[]) => {
    for (const width of [681, 720, 721, 820, 960, 1280]) {
      await resize(p, width)
      const issues = await p.js(`
        await document.fonts.ready
        const issues = [], rect = e => e.getBoundingClientRect()
        const aligned = els => {
          const mids = els.map(rect).map(r => r.top + r.height / 2)
          return Math.max(...mids) - Math.min(...mids) <= 1.5
        }
        const all = selector => [...document.querySelectorAll(selector)]
        if (all('.wallet').length !== 1 || !document.querySelector('${labels[0] === 'Connect' ? '.workflow .connect' : 'header .account .avatar'}')) issues.push('wallet')
        if (all('.checklist table, .checklist .count').length || all('.batch .method').length !== 1 || all('.signature-counts').length !== 1) issues.push('duplicate summary')
        if (!aligned([...all('.flow-stages .step-n'), ...all('.batch-tools > *')])) issues.push('steps and tools')
        // The ⓘ and the row's last control end on one centre line.
        const centre = e => rect(e).left + rect(e).width / 2
        if (Math.abs(centre(document.querySelector('.verify-toggle')) - centre(document.querySelector('.signed-head .disclose'))) > 1) issues.push('right edge')
        const buttons = all('.flow-buttons button')
        if (buttons.map(b => b.innerText).join() !== ${JSON.stringify(labels.join())}) issues.push('wrong actions')
        // Each action starts at its own step's left edge, directly beneath it.
        const steps = all('.flow-stages li'), names = steps.map(s => s.querySelector('.step-label').innerText)
        for (const b of buttons) {
          const step = rect(steps[names.indexOf(b.matches('.share-action') ? 'Share' : b.innerText)] ?? document.body), r = rect(b)
          if (Math.abs(step.left - r.left) > 1 || r.top < step.bottom || r.top - step.bottom > 12) issues.push('action not beneath its step')
        }
        if (!aligned(all('.flow-stages .step-n')) || !aligned(buttons)) issues.push('step alignment')
        if (buttons.length === 2 && Math.abs(rect(buttons[0]).width - rect(buttons[1]).width) > 1) issues.push('button widths')
        if (!aligned(all('.identity .chain-name, .identity .copy, .identity .nonce, .signed-head > *'))) issues.push('Safe row')
        if (rect(document.querySelector('.review-calls')).top > 200) issues.push('extra rows before calls')
        if (all('html, .workflow, .flow-buttons, .identity').some(el => el.scrollWidth > el.clientWidth + 1)) issues.push('overflow')
        return issues
      `)
      expect({ labels, width, issues }).toEqual({ labels, width, issues: [] })
    }
  }
  await check(['Connect', 'Copy link'])
  await p.click('Connect wallet')
  await p.until(p.button('Sign transaction'), 'ready to sign')
  await check(['Sign', 'Copy link'])
  await click(p, 'header .account')
  expect(await p.js("return document.activeElement.matches('.copy-account')")).toBe(true)
  expect(await p.js("return document.querySelector('main').inert")).toBe(true)
  await keys(p, 'Escape', 27)
  expect(await p.js("return document.activeElement.matches('header .account')")).toBe(true)
  await click(p, 'header .account')
  await keys(p, 'Tab', 9)
  expect(await p.js("return !document.querySelector('main').inert && document.activeElement.matches('header a.icon-btn')")).toBe(true)
  await keys(p, 'Tab', 9)
  expect(await p.js("return document.activeElement.matches('[aria-label=\"Settings\"]')")).toBe(true)
  await keys(p, 'Tab', 9)
  expect(await p.js("return document.activeElement.matches('.workflow [aria-label=\"Sign transaction\"]')")).toBe(true)
  await p.click('Sign transaction')
  await p.confirmRpc('Sign')
  await p.until(p.button('Copy signed link'), 'the link with a new signature')
  await check(['Copy signed link'])
  expect(await p.js("return document.querySelector('#signers').hidden")).toBe(true)
  await p.click('1 of 2 signed')
  expect(await p.js("return document.querySelector('.signer .tap').dataset.tip")).toBe(ACCOUNTS[1].address)
  expect(await p.js("return document.querySelector('.signer .tap .avatar').isEqualNode(document.querySelector('header .account .avatar'))")).toBe(true)
  await click(p, '.signer .tap')
  expect(await p.copied()).toBe(ACCOUNTS[1].address)
  expect(await p.js("return document.querySelector('.signer .tap.ok').dataset.tip")).toBe(ACCOUNTS[1].address)
  await p.click('Copy signed link')
  const signed = await p.copied()
  expect(await p.js("return !!document.querySelector('.signer .tap.ok, .tip.on')")).toBe(false)
  expect(signed).toBe(await p.js('return location.href'))
  expect(signed).not.toBe(link)
  await resize(p, 390)
  await p.until("document.querySelector('header .account')", 'the wallet in the phone header')
  expect(await p.js("return !document.querySelector('#signers').hidden && document.querySelectorAll('.wallet').length === 1")).toBe(true)
  await click(p, 'header .account')
  for (const width of [320, 375, 399, 400, 680, 681, 1280]) {
    await resize(p, width)
    expect(await p.js(`
      const box = sel => document.querySelector(sel).getBoundingClientRect()
      const wallet = box('header .account'), menu = box('.menu'), avatar = box('.account .avatar')
      const address = document.querySelector('.copy-account .mono')
      return document.activeElement.matches('.copy-account') && document.querySelectorAll('.menu button').length === 2 &&
        avatar.width > 0 && wallet.right <= box('header a.icon-btn').left &&
        (box('header').width < 400 ? menu.left <= wallet.left && menu.right >= wallet.right : wallet.right === menu.right) &&
        menu.left > 0 && menu.right < innerWidth && menu.top > wallet.bottom && address.scrollWidth <= address.clientWidth &&
        address.textContent === '${ACCOUNTS[1].address}' && address.clientHeight <= 2 * parseFloat(getComputedStyle(address).lineHeight) + 1
    `)).toBe(true)
  }
  // A real outside click dismisses the menu without activating the control beneath the pointer.
  const point = await p.js(`
    const r = document.querySelector('.signer-toggle').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  `)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await p.cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
  expect(await p.js("return !document.querySelector('.menu') && !document.querySelector('#signers').hidden")).toBe(true)
  await click(p, 'header .account')
  await p.click('Disconnect')
  expect(await p.js("return document.activeElement.matches('.workflow .connect') && !document.querySelector('header .wallet, .menu')")).toBe(true)
  expect(await p.js('return location.href')).toBe(signed)
}, 30_000)

ui('The compact file controls import a payload, reopen a batch and add signatures without replacing it', async () => {
  const p = await load()
  await resize(p, 320)
  await p.click('Continue with 3 Safes')
  await p.click('Build transaction')
  const source = JSON.stringify({ transactions: [{ to: sb.team, value: '0', data: '0x' }] })
  await pickFile(p, 'Import JSON', source, true)
  await p.until("document.querySelector('.payload [role=status]')", 'the builder file', 4000)
  expect(await p.js("return document.querySelector('.payload textarea').value")).toBe(source)
  await p.click('Review 3 Safes')
  await p.confirmRpc('Simulate')
  await p.until("document.querySelector('.share-review a')", 'the batch', 5000)
  const original = await p.js("return document.querySelector('.share-review a').href")
  await click(p, '.share-review a')
  await p.until("document.querySelector('.fingerprint')", 'the signing page')
  const fingerprint = await p.js("return document.querySelector('.fingerprint').textContent")
  expect(await p.js("return document.querySelector('.fingerprint').ariaLabel")).toContain(fingerprint)
  await p.click('Connect wallet')
  await p.until(p.button('Sign 3'), 'the three local calls', 5000)
  await p.click('Sign 3')
  await p.confirmRpc('Sign')
  await p.until("document.querySelector('.flow-stages li:nth-child(2).done')", 'a signature on every Safe', 5000)
  // The lower threshold on the final Safe puts Execute next to only that count.
  await p.until(p.button('Execute'), 'the single ready row', 5000)
  expect(await p.js("return [...document.querySelectorAll('.transactions .count')].map(el => el.ariaLabel)"))
    .toEqual(['1 of 2 signatures', '1 of 2 signatures', '1 of 1 signatures'])
  expect(await p.js("return !!document.querySelector('.sticky [role=progressbar]')")).toBe(false)
  expect(await p.js("return !!document.querySelector('.transactions tr:last-child .exec:enabled')")).toBe(true)
  expect(await p.js("return [...document.querySelectorAll('.transactions .ico.done')].map(el => el.ariaLabel)")).toEqual(Array(3).fill('You signed this'))
  expect(await p.js("return document.querySelector('.transactions').innerText")).not.toMatch(/You signed|No data|ABI verified|Simulation passed/)
  await checkTable(p, true)
  await p.cdp('Emulation.setTouchEmulationEnabled', { enabled: true })
  for (const width of [320, 351, 390, 680, 681, 1280]) {
    await resize(p, width)
    await p.until("document.querySelector('header .account')", 'wallet at ' + width)
    expect(await p.js(`
      const button = document.querySelector('.share-action'), label = document.querySelector('.flow-stages li:last-child .step-label')
      const b = button.getBoundingClientRect(), l = label.getBoundingClientRect()
      return button.innerText === 'Copy signed link' && b.width > 0 && l.height < 24 &&
        l.bottom < b.top && (innerWidth <= 680 || Math.abs(label.parentElement.getBoundingClientRect().left - b.left) <= 1) &&
        document.documentElement.scrollWidth === document.body.clientWidth
    `)).toBe(true)
  }
  await p.click('Batch details')
  expect(await p.text()).toContain('Copy signatures only')
  await p.js("document.querySelector('.fingerprint').focus()")
  await keys(p, 'Escape', 27)
  expect(await p.js("return document.activeElement.matches('.verify-toggle[aria-expanded=false]') && document.querySelector('#batch-verification').hidden")).toBe(true)
  await resize(p, 320)
  await p.until("document.querySelector('header .account')", 'the mobile wallet')
  await p.click('Batch details')
  expect(await p.js("return document.querySelector('.fingerprint').innerText")).toBe(fingerprint)
  expect(await p.text()).toContain('Copy signatures only')
  expect(await p.text()).toContain('The link carries signatures')
  await p.click('Batch details')
  expect(await p.text()).not.toContain('Copy signatures only')
  const left = await p.js("return document.querySelector('.share-action').getBoundingClientRect().left")
  await p.click('Copy signed link')
  const signed = await p.copied()
  expect(await p.js("return document.querySelector('.share-action').innerText")).toBe('Copied!')
  expect(await p.js("return document.querySelector('.share-action').getBoundingClientRect().left")).toBe(left)
  const recipient = await load()
  await resize(recipient, 320)
  await pickFile(recipient, 'Import batch', fileText(original))
  await recipient.until("document.querySelectorAll('.transactions .count').length === 3", 'the imported batch', 5000)
  await recipient.click('Add signatures')
  await pickFile(recipient, 'Import signatures from a batch file', fileText(signed))
  await recipient.until("document.querySelector('.signer-toggle') && !document.querySelector('.signature-input')", 'the signer added', 5000)
  expect(await recipient.js("return [...document.querySelectorAll('.transactions .count')].map(c => c.innerText)")).toEqual(['1/2', '1/2', '1/1'])
  await recipient.click('1 signer')
  expect(await recipient.js("return document.querySelectorAll('.signer').length")).toBe(1)
  expect(await recipient.js("return document.querySelector('.fingerprint').textContent")).toBe(fingerprint)
  expect(await recipient.js("return document.documentElement.scrollWidth - document.documentElement.clientWidth")).toBe(0)
}, 30_000)
