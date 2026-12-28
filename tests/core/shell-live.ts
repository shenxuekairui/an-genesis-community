// Standalone synthetic test: node tests/core/shell-live.ts
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash, X509Certificate } from 'node:crypto'
import { createServer } from 'node:https'
import { chromium, type Browser } from '@playwright/test'
import { build } from 'vite'
import { localTls } from '../../infra/local/tls.ts'

const files = new Map<string, Uint8Array>()
async function pack(next = false) {
  const built = await build({ root: 'web', configFile: 'web-offline.config.ts', logLevel: 'error',
    plugins: next ? [{ name: 'synthetic-update', transformIndexHtml: {
      order: 'pre', handler: html => html.replace('<head>', '<head><meta name="build" content="next">'),
    } }] : [], build: { write: false } })
  for (const item of [built].flat()) {
    assert('output' in item)
    for (const file of item.output) {
      const bytes = file.type === 'chunk' ? file.code : file.source
      files.set('/' + file.fileName, typeof bytes === 'string' ? Buffer.from(bytes) : bytes)
    }
  }
}
await pack()
assert(files.has('/sw.js') && files.has('/index.html'))
const pins = [...files.keys()].filter(p => p !== '/sw.js').sort()
const tls = localTls('test')
const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
const pin = createHash('sha256').update(key).digest('base64')
let corrupt = false
const requests: { path: string, cookie: boolean }[] = []
const server = createServer(tls, (req, res) => {
  const path = req.url ?? ''
  requests.push({ path, cookie: Boolean(req.headers.cookie) })
  if (path === '/prepare') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'test=synthetic; Secure; HttpOnly; Path=/' })
    return res.end('<!doctype html><title>synthetic</title>')
  }
  const file = files.get(path === '/' ? '/index.html' : path)
  if (!file) {
    res.writeHead(404, { 'Cache-Control': 'no-store' })
    return res.end()
  }
  const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html'
  res.writeHead(200, {
    'Content-Type': type, 'Cache-Control': 'no-cache',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'",
    'X-Test-Private': 'synthetic',
  })
  if (corrupt && path === '/sw.js') return res.end(Buffer.concat([file, Buffer.from('\n// changed')]))
  if (corrupt && path.endsWith('.js')) return res.end(Buffer.alloc(file.length, 32))
  res.end(file)
})

server.listen(0, '127.0.0.1')
await once(server, 'listening')
let browser: Browser | undefined
try {
  const address = server.address()
  assert(address && typeof address !== 'string')
  const origin = 'https://localhost:' + address.port
  browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
  const context = await browser.newContext()
  const first = await context.newPage()
  await first.goto(origin + '/prepare')
  await first.evaluate(async () => {
    const registration = await navigator.serviceWorker.register('/sw.js', { type: 'module', updateViaCache: 'none' })
    const installing = registration.installing
    await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        const check = () => { if (installing?.state === 'redundant') reject(new Error('Install failed')) }
        installing?.addEventListener('statechange', check)
        check()
        window.setTimeout(() => reject(new Error('Install timed out')), 15000)
      }),
    ])
  })
  const staged = requests.filter(r => pins.includes(r.path))
  assert.deepEqual(staged.map(r => r.path).sort(), pins)
  assert(staged.every(r => !r.cookie))
  await first.close()
  const page = await context.newPage()
  const response = await page.goto(origin)
  assert(response && response.fromServiceWorker())
  assert.equal(await response.headerValue('x-test-private'), null)
  assert.equal(await response.headerValue('content-security-policy'), "default-src 'self'; object-src 'none'")
  await page.getByRole('button', { name: '登录', exact: true }).waitFor()
  assert.equal(await page.getByLabel('账号', { exact: true }).inputValue(), '')
  const inspect = () => page.evaluate(async () => {
    const names = await caches.keys()
    const paths = []
    for (const name of names) {
      const cache = await caches.open(name)
      for (const request of await cache.keys()) paths.push(new URL(request.url).pathname)
    }
    return { names, paths: paths.sort() }
  })
  const original = await inspect()
  assert.equal(original.names.length, 1)
  assert.deepEqual(original.paths, pins)

  // A changed worker and a wrong same-size script must not evict the good build.
  corrupt = true
  const update = () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    const done = new Promise<string>((resolve, reject) => {
      registration.addEventListener('updatefound', () => {
        const next = registration.installing!
        next.addEventListener('statechange', () => {
          if (next.state === 'redundant' || next.state === 'installed') resolve(next.state)
        })
      }, { once: true })
      window.setTimeout(() => reject(new Error('Update timed out')), 15000)
    })
    await registration.update()
    return done
  })
  assert.equal(await update(), 'redundant')
  assert.deepEqual(await inspect(), original)
  corrupt = false
  await pack(true)
  assert.equal(await update(), 'installed')
  assert.equal((await inspect()).names.length, 2)
  assert.equal(await page.evaluate(() => fetch('/').then(r => r.text()).then(html => html.includes('name="build"'))), false)
  await page.close()
  await context.setOffline(true)
  const offline = await context.newPage()
  assert((await offline.goto(origin))?.fromServiceWorker())
  await offline.getByRole('button', { name: '登录', exact: true }).waitFor()
  assert.equal(await offline.getByLabel('密码', { exact: true }).inputValue(), '')
  await offline.locator('meta[name="build"][content="next"]').waitFor({ state: 'attached' })
  const active = await offline.evaluate(() => caches.keys())
  assert.equal(active.length, 1)
  assert.notEqual(active[0], original.names[0])
  const bypass = await offline.evaluate(async () => {
    const results = []
    for (const url of ['/api/v1/session', '/index.html?token=synthetic', '/api/v1/files/synthetic/content']) {
      results.push(await fetch(url, { cache: 'no-store' }).then(() => 'unexpected', () => 'offline'))
    }
    return results
  })
  assert.deepEqual(bypass, ['offline', 'offline', 'offline'])
  // A cached HTML response with unchanged headers but wrong bytes must
  // fail closed offline. Online fallback must still check pins without cookies.
  await offline.evaluate(async () => {
    const cache = await caches.open((await caches.keys())[0]!)
    const hit = (await cache.match('/index.html'))!
    const data = new Uint8Array(await hit.arrayBuffer())
    data[0] = data[0]! ^ 1
    await cache.put('/index.html', new Response(data, { headers: hit.headers }))
  })
  assert.equal(await offline.evaluate(() => fetch('/').then(() => false, () => true)), true)
  await context.setOffline(false)
  const count = requests.length
  const recovered = await offline.evaluate(() => fetch('/').then(r => r.text()))
  assert.equal(recovered, Buffer.from(files.get('/index.html')!).toString('utf8'))
  assert.deepEqual(requests.slice(count).filter(r => r.path === '/index.html'), [{ path: '/index.html', cookie: false }])
  console.log('PASS offline Edge: public pins only, no cookies, CSP preserved, rejected bad update, activated verified replacement after closing old page, cold tab offline, private routes excluded, corrupted cache rejected and clean network fallback')
} finally {
  try { await browser?.close() } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}
