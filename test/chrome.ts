// Headless Chrome over the DevTools protocol, for tests that drive the built app. Every page opens in a browser context
// of its own, with its own localStorage: a separate person's browser. page(other.context) opens another tab of that one.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type Page = Awaited<ReturnType<Awaited<ReturnType<typeof startChrome>>['page']>>

export async function startChrome(path: string) {
  const profile = mkdtempSync(join(tmpdir(), 'safe-sync-chrome-'))
  // Nothing but this machine: no other name resolves, so the app can't reach a real RPC or Safe service from a test.
  const proc = Bun.spawn([path, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdout: 'ignore', stderr: 'ignore' })
  let port: string[] = []
  for (let i = 0; port.length < 2; i++) {
    port = await Bun.file(`${profile}/DevToolsActivePort`).text().then(t => t.trim().split('\n'), () => [])
    if (i > 100) throw new Error("Chrome didn't start")
    if (port.length < 2) await Bun.sleep(100)
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port[0]}${port[1]}`)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  const pending = new Map<number, (m: any) => void>(), listeners = new Set<(m: any) => void>()
  let seq = 0
  ws.onmessage = e => { const m = JSON.parse(String(e.data)); if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id) } else listeners.forEach(f => f(m)) }
  const send = (method: string, params = {}, sessionId?: string) => new Promise<any>((resolve, reject) => {
    pending.set(++seq, m => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)))
    ws.send(JSON.stringify({ id: seq, method, params, ...(sessionId ? { sessionId } : {}) }))
  })

  // Every page is a process. Left open, a full run ends with hundreds and slows the whole machine.
  const contexts = new Set<string>()
  async function closePages() {
    listeners.clear()
    const open = [...contexts]; contexts.clear()
    await Promise.all(open.map(browserContextId => send('Target.disposeBrowserContext', { browserContextId }).catch(() => {})))
  }

  async function page(context?: string) {
    const browserContextId: string = context ?? (await send('Target.createBrowserContext')).browserContextId
    contexts.add(browserContextId)
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const cdp = (method: string, params = {}) => send(method, params, sessionId)
    /** Calls `f` with each of this page's `event`s (a DevTools protocol event, such as Fetch.requestPaused). */
    const on = (event: string, f: (params: any) => void) => listeners.add(m => { if (m.sessionId === sessionId && m.method === event) f(m.params) })
    await cdp('Page.enable'); await cdp('Runtime.enable')
    const js = async (body: string) => {
      const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result.value
    }
    const text = (): Promise<string> => js('return document.body.innerText')
    /** Waits for a state of the page, never a fixed time. */
    async function until(cond: string, what: string, ms = 30_000) {
      for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await js(`return !!(${cond})`).catch(() => false)) return
      throw new Error(`Timed out waiting for ${what}. The page says:\n${(await text().catch(() => '')).slice(0, 2000)}`)
    }
    /** Loads `url` afresh (through a blank page, so a link differing only after # loads too); copying lands in window.__copied. */
    async function go(url: string) {
      await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url })
      await until(`document.readyState === 'complete' && document.querySelector('main')`, url)
      await js('navigator.clipboard.writeText = async t => { window.__copied = t }')
    }
    /** A button by its text or accessible label, including controls abbreviated on phones. */
    const button = (label: string) => `[...document.querySelectorAll('button')].find(b => !b.disabled && [b.textContent.trim(), b.ariaLabel].includes(${JSON.stringify(label)}))`
    async function click(label: string) {
      await until(button(label), `a "${label}" button`)
      await js(`${button(label)}.click()`)
    }
    async function confirmRpc(label: string) {
      const action = `document.querySelector('dialog.rpc-consent[open] .row button:last-child:enabled')`
      await until(`${action}?.textContent.trim() === ${JSON.stringify(label)}`, `RPC confirmation for ${label}`, 5000)
      await js(`${action}.click()`)
    }
    /** Takes what was last copied, and clears it for the next copy. */
    async function copied(): Promise<string> {
      await until('window.__copied', 'something copied')
      return js('const t = window.__copied; window.__copied = undefined; return t')
    }
    const type = (selector: string, value: string) => js(`const el = document.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input'))`)
    return { context: browserContextId, cdp, on, js, text, until, go, button, click, confirmRpc, copied, type }
  }
  return { page, closePages, stop: () => { ws.close(); proc.kill(); rmSync(profile, { recursive: true, force: true }) } }
}
