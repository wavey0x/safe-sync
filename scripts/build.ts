// Builds dist/safe-sync.html: one self-contained file (no CDN, no server), so anyone can
// host it anywhere and signers can check its sha256 against the published one.
// Usage: bun scripts/build.ts [--serve]
import { createHash } from 'node:crypto'

const root = decodeURIComponent(new URL('..', import.meta.url).pathname)

/** The page, built from src. Tests that drive the app in a browser use it as it is, without writing dist. */
export async function build(): Promise<string> {
  const out = await Bun.build({ entrypoints: [`${root}src/boot.ts`], minify: true, target: 'browser' })
  if (!out.success) throw new AggregateError(out.logs, 'build failed')
  if (out.outputs.length !== 1) throw new Error('Safe Sync must be a single script')
  const licenses = await Promise.all(['fflate', 'pako'].map(async name =>
    `/* ${name}\n${await Bun.file(`${root}node_modules/${name}/LICENSE`).text()} */\n`))
  // Workers reuse this exact function, including all dependencies, without
  // loading another file or reading script text from the page.
  const js = (licenses.join('') + '(function safeSyncBundle(){\n' + await out.outputs[0].text() + '\n})();').replaceAll('</script', '<\\/script')
    // Bun emits literal tabs and line breaks in Lit's whitespace sets. Keep the same characters escaped
    // so trimming trailing whitespace during checkout cannot change the script's CSP digest.
    .replace(/(`\[\^? )\t\n(?=\\f\\r)/g, '$1\\t\\n')
  const hash = createHash('sha256').update(js.replace(/\r\n?/g, '\n')).digest('base64')
  // Keep typography and the app mark in the same verifiable file. No runtime font or CDN requests.
  const src = (name: string) => Bun.file(`${root}src/${name}`)
  const font = async (name: string) => {
    const dir = `${root}node_modules/@fontsource-variable/${name}`
    const data = await Bun.file(`${dir}/files/${name}-latin-wght-normal.woff2`).bytes()
    return { woff: Buffer.from(data).toString('base64'), license: await Bun.file(`${dir}/LICENSE`).text() }
  }
  const [sans, mono] = await Promise.all([font('geist'), font('geist-mono')])
  const styles = await Promise.all(['style', 'compose', 'review', 'settings'].map(name => src(`${name}.css`).text()))
  const css = `/* ${sans.license}\n${mono.license} */\n` + styles.join('\n').replace('/*FONT*/', sans.woff).replace('/*MONO*/', mono.woff)
  // An open tab compares this with the page now served, to know whether it's out of date.
  const id = createHash('sha256').update(js + css).digest('hex').slice(0, 16)
  const mark = Buffer.from(await src('mark.svg').bytes()).toString('base64')
  return (await src('index.html').text()).replace('/*HASH*/', hash).replace('/*BUILD*/', id).replace('/*MARK*/', mark).replace('/*CSS*/', () => css).replace('/*JS*/', () => js)
}

if (import.meta.main) {
  const html = await build()
  await Bun.write(`${root}dist/safe-sync.html`, html)
  await Bun.write(`${root}dist/llms.txt`, Bun.file(`${root}docs/agents.md`))
  console.log(`dist/safe-sync.html  ${(html.length / 1024).toFixed(0)} KB  sha256 ${createHash('sha256').update(html).digest('hex')}`)
  if (process.argv.includes('--serve')) {
    const server = Bun.serve({ port: Number(process.env.PORT ?? 5173), fetch(req) {
      if (new URL(req.url).pathname === '/llms.txt') return new Response(Bun.file(`${root}dist/llms.txt`))
      return new Response(Bun.file(`${root}dist/safe-sync.html`), { headers: { 'content-type': 'text/html' } })
    } })
    console.log(`serving on http://localhost:${server.port}`)
  }
}
