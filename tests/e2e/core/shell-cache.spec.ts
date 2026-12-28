import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'

const origin = 'https://shell.example.invalid'
const modules = ['/src/local/shell-policy.ts', '/src/local/shell-cache.ts'] as const
const html = '<main>合成离线壳</main>'
const script = 'export default 1'
const csp = "default-src 'self'"
function pin(path: string, body: string) {
  return { path, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') }
}

test('stages isolated HTTPS shells, survives failed replacement and rechecks offline bytes and policies',
  async ({ context, page, request }) => {
    const sources = new Map<string, string>()
    for (const path of modules) {
      const response = await request.get(path)
      expect(response.ok()).toBe(true)
      sources.set(path, await response.text())
    }
    const seen: { path: string, cookie: string | null, referrer: string | null }[] = []
    let privateAsset = false
    await context.addCookies([{ url: origin, name: 'session', value: 'synthetic' }])
    await context.route(origin + '/**', async route => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      if (path === '/host') return route.fulfill({ contentType: 'text/html', body: '<main></main>' })
      if (sources.has(path)) return route.fulfill({ contentType: 'text/javascript', body: sources.get(path)! })
      if (path !== '/index.html' && path !== '/assets/main.js') return route.abort()
      seen.push({ path, cookie: await req.headerValue('cookie'), referrer: await req.headerValue('referer') })
      const document = path === '/index.html'
      await route.fulfill({
        body: document ? html : script,
        contentType: document ? 'text/html' : 'text/javascript',
        headers: {
          'Content-Security-Policy': csp, 'X-User-Id': 'synthetic',
          'Cache-Control': !document && privateAsset ? 'private' : 'public',
        },
      })
    })
    await page.goto(origin + '/host')
    const host = await page.evaluateHandle(async ({ modules, pins }) => {
      const { shellPolicy } = await import(modules[0]) as typeof import('../../../web/src/local/shell-policy.ts')
      const { stageShell, readShell } = await import(modules[1]) as typeof import('../../../web/src/local/shell-cache.ts')
      const policy = shellPolicy('web', location.origin, pins)
      const install = () => stageShell(policy, caches, fetch)
      const current = structuredClone(await install())
      const read = (path: string) => readShell(policy, caches, current, new Request(location.origin + path))
      return {
        name: current.name,
        install,
        async inspect() {
          const root = await read('/')
          return {
            body: await root?.text(), policy: root?.headers.get('Content-Security-Policy'),
            user: root?.headers.get('X-User-Id'), script: await (await read('/assets/main.js'))?.text(),
            privateRoute: await read('/api/v1/session') === null, query: await read('/?invite=test') === null,
          }
        },
        async tamper(changeHeaders: boolean) {
          const cache = await caches.open(current.name)
          const entry = (await cache.match('/index.html'))!
          const headers = new Headers(entry.headers)
          if (changeHeaders) headers.delete('Content-Security-Policy')
          const original = await entry.clone().text()
          await cache.put('/index.html', new Response(changeHeaders ? original : original.replace('合成', '变更'), { headers }))
          try {
            return await (await read('/'))?.text()
          } finally {
            await cache.put('/index.html', entry)
          }
        },
        async remove() {
          await caches.delete(current.name)
          return { missing: await read('/') === null, remaining: await caches.keys() }
        },
      }
    }, { modules, pins: [pin('/index.html', html), pin('/assets/main.js', script)] })
    const name = await host.evaluate(h => h.name)
    privateAsset = true
    await expect(host.evaluate(h => h.install())).rejects.toThrow('INVALID_SHELL')
    expect(await page.evaluate(() => caches.keys())).toEqual([name])
    expect(seen).toEqual(['/index.html', '/assets/main.js', '/index.html', '/assets/main.js']
      .map(path => ({ path, cookie: null, referrer: null })))

    await context.setOffline(true)
    expect(await host.evaluate(h => h.inspect())).toEqual({
      body: html, policy: csp, user: null, script, privateRoute: true, query: true,
    })
    await expect(host.evaluate(h => h.tamper(true))).rejects.toThrow('INVALID_SHELL')
    await expect(host.evaluate(h => h.tamper(false))).rejects.toThrow('INVALID_SHELL')
    expect(await host.evaluate(h => h.remove())).toEqual({ missing: true, remaining: [] })
  })
