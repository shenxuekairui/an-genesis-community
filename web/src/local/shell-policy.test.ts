import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { shellPolicy } from './shell-policy.ts'

const origin = 'https://shell.example.invalid'
const page = '<main>离线壳</main>'
const js = 'export default 1'
function pin(path: string, text: string) {
  return { path, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') }
}
const pins = [pin('/index.html', page), pin('/assets/main-H1_ELN.js', js), pin('/assets/main-G7.css', 'a{}')]
const index = origin + pins[0]!.path
const script = origin + pins[1]!.path
const policy = shellPolicy('web', origin, pins)
function reply(url: string, body: BodyInit, init: ResponseInit = {}) {
  const response = new Response(body, { headers: { 'Content-Type': 'text/html' }, ...init })
  return Object.defineProperty(response, 'url', { value: url })
}

test('only web HTTPS and explicit immutable shell build paths can be installed', () => {
  for (const platform of ['android', 'ios', '']) expect(() => shellPolicy(platform, origin, pins)).toThrow()
  for (const address of ['http://example.invalid', origin + '/', origin + '/a', 'https://user@example.invalid']) {
    expect(() => shellPolicy('web', address, pins)).toThrow()
  }
  for (const path of ['/api/v1/session', '/assets/../index.html', '/assets/f.js?key=a', '//other.invalid',
    '/assets/a.js.map', '/assets/a.png', '/assets/%2e.js', '/index.html']) {
    expect(() => shellPolicy('web', origin, [...pins, pin(path, js)])).toThrow()
  }
  expect(() => shellPolicy('web', origin, pins.slice(1))).toThrow()
  const list = structuredClone(pins)
  const copy = shellPolicy('web', origin, list)
  list[0]!.path = '/api/v1/session'
  expect(copy.installationRequests().map(req => req.url)).toEqual(pins.map(p => origin + p.path))
  for (const request of copy.installationRequests()) {
    expect(request).toMatchObject({
      method: 'GET', credentials: 'omit', redirect: 'error', mode: 'same-origin', referrerPolicy: 'no-referrer',
    })
    expect(copy.key(request)).toBe(request.url)
  }
})

test('queries, private routes, foreign assets and credentialed operations never match the shell', () => {
  expect(policy.key(new Request(origin))).toBe(index)
  for (const url of ['/api/v1/session', '/api/v1/sources/x/files/y', '/login', '/exports/a',
    '/?invite=synthetic', '/index.html?', '/assets/main-H1_ELN.js?key=synthetic', '/assets/unknown.js']) {
    expect(policy.key(new Request(origin + url))).toBeNull()
  }
  expect(policy.key(new Request('https://elsewhere.invalid/index.html'))).toBeNull()
  for (const method of ['HEAD', 'POST', 'PUT']) expect(policy.key(new Request(index, { method }))).toBeNull()
  for (const name of ['Authorization', 'X-CSRF-Token', 'Range', 'Idempotency-Key']) {
    expect(policy.key(new Request(script, { headers: { [name]: 'example' } }))).toBeNull()
  }
})

test('only exact static bytes survive, with document security headers and no personal metadata', async () => {
  const bytes = new TextEncoder().encode(page)
  const stream = new ReadableStream({ start(c) {
    c.enqueue(bytes.slice(0, 9))
    c.enqueue(bytes.slice(9))
    c.close()
  } })
  const result = await policy.verify(index, reply(index, stream, { headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'",
    'X-User-Id': 'synthetic', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding',
  } }))
  expect(await result.text()).toBe(page)
  expect(result.headers.get('Content-Security-Policy')).toBe("default-src 'self'")
  expect(result.headers.has('X-User-Id')).toBe(false)
  expect(result.headers.has('Content-Encoding')).toBe(false)
  const asset = await policy.verify(script, reply(script, js, { headers: { 'Content-Type': 'application/javascript' } }))
  expect(await asset.text()).toBe(js)
})

test('rejects wrong content, redirects, private responses, partial data and HTML fallbacks', async () => {
  for (const bad of [
    reply(index, page.slice(1)), reply(index, page.replace('离', '同')), reply(index, page, { status: 206 }),
    reply(origin + '/login', page), Object.defineProperty(reply(index, page), 'redirected', { value: true }),
  ]) await expect(policy.verify(index, bad)).rejects.toThrow('INVALID_SHELL')
  for (const [name, value] of Object.entries({
    'Cache-Control': 'private, max-age=60', Vary: 'Accept-Encoding, Cookie', 'Content-Disposition': 'attachment',
    'X-CSRF-Token': 'token', 'Set-Cookie': 'synthetic', 'Content-Range': 'bytes 0-12/24',
  })) {
    const response = reply(index, page, { headers: { 'Content-Type': 'text/html', [name]: value } })
    await expect(policy.verify(index, response)).rejects.toThrow('INVALID_SHELL')
  }
  await expect(policy.verify(script, reply(script, js))).rejects.toThrow('INVALID_SHELL')
})

test('stops reading an oversized response before buffering the rest', async () => {
  let cancelled = false
  const huge = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(100)) },
    cancel() { cancelled = true },
  })
  await expect(policy.verify(index, reply(index, huge))).rejects.toThrow('INVALID_SHELL')
  expect(cancelled).toBe(true)
})
