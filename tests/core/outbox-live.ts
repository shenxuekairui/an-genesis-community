// Standalone Windows integration: node tests/core/outbox-live.ts.
// Uses the same exclusive synthetic cluster as test:pg and disposable Edge contexts.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { chromium, type Browser } from '@playwright/test'
import { build } from 'vite'
import { exampleSources } from '../../contracts/examples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { sourceFixture } from './source-fixture.ts'

async function address() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const endpoint = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(endpoint && typeof endpoint !== 'string')
  return { port: endpoint.port, origin: 'https://localhost:' + endpoint.port }
}

async function run() {
  const { port, origin } = await address()
  const tls = localTls('test')
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const bundle = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false, lib: {
        entry: {
          outbox: resolve('web/src/local/outbox.ts'),
          writer: resolve('web/src/platform/web-draft-writer.ts'),
          capture: resolve('web/src/platform/web-capture.tsx'),
          client: resolve('web/src/platform/session-client.ts'),
          shelf: resolve('web/src/platform/SourceShelf.tsx'),
        },
        formats: ['es'], fileName: (_, name) => name + '.js',
      },
    },
  })
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin } = fixture
  const api = secureApi({ pool, limits, storage, origin }, tls)
  let browser: Browser | undefined
  try {
    const styles: string[] = []
    for (const output of [bundle].flat()) {
      assert('output' in output)
      for (const part of output.output) {
        if (part.type === 'asset' && part.fileName.endsWith('.css')) {
          styles.push('/' + part.fileName)
          api.get('/' + part.fileName, (_, reply) => reply.type('text/css').send(Buffer.from(part.source)))
        }
        if (part.type === 'chunk') api.get('/' + part.fileName, (_, reply) =>
          reply.type('text/javascript').send(part.code))
      }
    }
    api.get('/', (_, reply) => reply.type('text/html').send('<!doctype html><title>synthetic</title>'))
    const calls: string[] = []
    const reads: string[] = []
    api.addHook('onResponse', async (req, reply) => {
      if (req.url.startsWith('/api/v1/sources')) {
        calls.push(req.method + ' ' + reply.statusCode)
        if (req.method === 'GET') reads.push(req.url)
      }
    })
    await api.listen({ host: '127.0.0.1', port })
    // Restrict local test trust to this ephemeral browser and test certificate.
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const context = await browser.newContext()
    const first = await context.newPage()
    await first.goto(origin)
    const paths = { outbox: '/outbox.js', client: '/client.js', writer: '/writer.js' }
    const draftId = randomUUID()
    const file = exampleSources.find(s => s.kind === 'managed')!.files[0]!
    const host = await first.evaluateHandle(async ({ paths, admin, draftId }) => {
      const { openOutbox } = await import(paths.outbox) as typeof import('../../web/src/local/outbox.ts')
      const { createSessionClient } = await import(paths.client) as typeof import('../../web/src/platform/session-client.ts')
      const { openWebDraftWriter } = await import(paths.writer) as typeof import('../../web/src/platform/web-draft-writer.ts')
      const account = await createSessionClient().login(admin.login, admin.password)
      const { userId, spaceId } = account
      const owner = { userId, spaceId, instanceId: 'synthetic', generation: crypto.randomUUID() }
      const db = await openOutbox()
      if (!await db.switchOwner(null, owner)) throw new Error('not empty')
      return openWebDraftWriter(db, owner, account, draftId, new AbortController().signal)
    }, { paths, admin, draftId })
    await context.setOffline(true)
    const saved = await host.evaluate(async (writer, { draftId, file }) => {
      const input = { draftId, expectedVersion: 0, text: '离线合成记录', files: [file], external: [] }
      const { signal } = new AbortController()
      writer.prepare(draftId, [{ ...file, position: 0, file: new Blob(['abc']) }], signal)
      return writer.save(input, signal)
    }, { draftId, file })
    assert.equal(saved.state.state, 'local')
    await first.close()
    await context.setOffline(false)

    async function send(lose: boolean) {
      const page = await context.newPage()
      try {
        await page.goto(origin)
        return await page.evaluate(async ({ paths, draftId, lose }) => {
          const { openOutbox } = await import(paths.outbox) as typeof import('../../web/src/local/outbox.ts')
          const { createSessionClient } = await import(paths.client) as typeof import('../../web/src/platform/session-client.ts')
          const client = createSessionClient(async (url, init) => {
            const response = await fetch(url, init)
            if (lose && init?.method === 'PUT' && response.ok) {
              await response.arrayBuffer()
              throw new TypeError('synthetic response loss')
            }
            return response
          })
          const account = await client.current()
          const db = await openOutbox()
          const actor = (await db.active())!
          const result = await db.sendSources(actor, draftId, 1, { account, client, signal: new AbortController().signal })
          const row = (await db.load(actor, draftId))!
          const journal = JSON.parse(row.checkpoint.payload)
          return { result, fileId: journal.receipts[1].files[0].fileId as string }
        }, { paths, draftId, lose })
      } finally { await page.close() }
    }
    await assert.rejects(send(true), /NETWORK_INTERRUPTED/)
    await setTimeout(1100)
    const { result, fileId } = await send(false)
    assert.equal(result.kind, 'received')
    assert.equal(result.refs.length, 2)
    assert.deepEqual(calls, ['POST 201', 'POST 201', 'PUT 200', 'GET 200', 'GET 200'])

    // The actual A11 host must recover the pinned v1 without granting
    // "synced" from K2 alone. A real retry rechecks both receipts, no PUT.
    const editor = await context.newPage()
    await editor.goto(origin)
    const states = await editor.evaluate(async ({ paths, draftId, modulePath }) => {
      const { openOutbox } = await import(paths.outbox) as typeof import('../../web/src/local/outbox.ts')
      const { createSessionClient } = await import(paths.client) as typeof import('../../web/src/platform/session-client.ts')
      const { openWebCapture } = await import(modulePath) as typeof import('../../web/src/platform/web-capture.tsx')
      const client = createSessionClient()
      const account = await client.current()
      const db = await openOutbox()
      const lifetime = new AbortController()
      try {
        const props = await openWebCapture(db, (await db.active())!, account, draftId, lifetime.signal, client)
        const item = props.initialDraft?.items[0]
        const bytes = item?.kind === 'file' ? await item.file.text() : null
        const events: unknown[] = []
        const finished = new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => reject(new Error('stalled transfer')), 10_000)
          props.draftPort.subscribe(snapshot => {
            events.push(snapshot)
            if (snapshot.state.state !== 'syncing') {
              window.clearTimeout(timer)
              resolve()
            }
          })
        })
        await props.draftPort.retry(draftId, 1)
        await finished
        return { initial: props.initialSnapshot, text: props.initialDraft?.text, bytes, events }
      } finally {
        lifetime.abort()
        db.close()
      }
    }, { paths, draftId, modulePath: '/capture.js' })
    const outstanding = { draftId, version: 1, state: { state: 'failed', code: 'REFERENCE_REQUIRED', localCopy: true } }
    assert.deepEqual(states, { initial: outstanding, text: '离线合成记录', bytes: 'abc',
      events: [{ draftId, version: 1, state: { state: 'syncing' } }, outstanding] })
    assert.deepEqual(calls, ['POST 201', 'POST 201', 'PUT 200', 'GET 200', 'GET 200', 'GET 200', 'GET 200'])
    await editor.close()

    // Explicit target, then lose the successful K3 response. A second
    // attempt receives a mismatched revision. Neither may claim success.
    async function link(mode: 'lost' | 'wrong-history' | 'confirm' | 'reopen') {
      const page = await context.newPage()
      try {
        await page.goto(origin)
        return await page.evaluate(async ({ paths, draftId, modulePath, mode }) => {
          const { openOutbox } = await import(paths.outbox) as typeof import('../../web/src/local/outbox.ts')
          const { createSessionClient } = await import(paths.client) as typeof import('../../web/src/platform/session-client.ts')
          const { openWebCapture } = await import(modulePath) as typeof import('../../web/src/platform/web-capture.tsx')
          const keys: string[] = []
          const client = createSessionClient(async (url, init) => {
            const response = await fetch(url, init)
            if (url === '/api/v1/record-commands') {
              keys.push(new Headers(init?.headers).get('Idempotency-Key')!)
              if (mode === 'lost' && response.ok) {
                await response.arrayBuffer()
                throw new TypeError('synthetic K3 response loss')
              }
            }
            if (mode === 'wrong-history' && String(url).endsWith('/revisions') && response.ok) {
              const history = await response.json()
              history.items.at(-1).snapshot.sourceRefs = []
              return Response.json(history)
            }
            return response
          })
          const account = await client.current()
          const db = await openOutbox()
          const actor = (await db.active())!
          const lifetime = new AbortController()
          try {
            if (mode === 'lost') {
              const created = await client.request<{ recordId: string, version: number }>('/records', {
                method: 'POST', operationId: crypto.randomUUID(), body: { kind: 'note', body: '合成目标' },
              })
              await db.pinReference(actor, draftId, 1, [{ id: created.recordId, baseVersion: created.version }])
            }
            const props = await openWebCapture(db, actor, account, draftId, lifetime.signal, client)
            const events: string[] = []
            if (mode !== 'reopen') {
              await new Promise<void>((resolve, reject) => {
                const timer = window.setTimeout(() => reject(new Error('K3 did not settle')), 10_000)
                props.draftPort.subscribe(snapshot => {
                  events.push(snapshot.state.state)
                  if (snapshot.state.state !== 'syncing') {
                    window.clearTimeout(timer)
                    resolve()
                  }
                })
                void props.draftPort.retry(draftId, 1).catch(reject)
              })
            }
            const row = (await db.load(actor, draftId, 1))!
            const { reference } = JSON.parse(row.checkpoint.payload)
            const history = await client.request<{ items: { action: string }[] }>(
              '/records/' + reference.targets[0].id + '/revisions')
            return { keys, key: row.recordKey, events, state: row.state, initial: props.initialSnapshot!.state,
              confirmed: reference.confirmed?.length ?? 0, actions: history.items.map(item => item.action) }
          } finally {
            lifetime.abort()
            db.close()
          }
        }, { paths, draftId, modulePath: '/capture.js', mode })
      } finally { await page.close() }
    }
    const lost = await link('lost')
    assert.deepEqual(lost.keys, [lost.key])
    assert.deepEqual(lost.events, ['syncing', 'failed'])
    assert.equal(lost.state.state, 'failed')
    assert.equal(lost.confirmed, 0)
    await setTimeout(1100)
    const mismatched = await link('wrong-history')
    assert.deepEqual(mismatched.keys, [lost.key])
    assert.deepEqual(mismatched.events, ['syncing', 'failed'])
    assert.equal(mismatched.state.state, 'failed')
    assert.equal(mismatched.confirmed, 0)
    const confirmed = await link('confirm')
    assert.deepEqual(confirmed.keys, [lost.key])
    assert.deepEqual(confirmed.events, ['syncing', 'synced'])
    assert.equal(confirmed.confirmed, 1)
    const restored = await link('reopen')
    assert.deepEqual(restored.initial, { state: 'synced' })
    assert.deepEqual(restored.keys, [])
    assert.deepEqual(restored.actions, ['create', 'reference'])
    assert.equal(calls.filter(call => call.startsWith('PUT')).length, 1)
    assert.equal(calls.filter(call => call.startsWith('POST')).length, 2)
    assert.equal(calls.filter(call => call === 'GET 200').length, 16)
    assert.equal(reads.filter(path => path.endsWith('/receipt?version=1')).length, 10)
    assert.equal(reads.filter(path => /^\/api\/v1\/sources\/[^/]+\?version=1$/.test(path)).length, 6)

    // A different browser profile has no IDB state or authentication cookies.
    const other = await browser.newContext()
    const second = await other.newPage()
    await second.goto(origin)
    assert(styles.length)
    for (const path of styles) await second.addStyleTag({ url: origin + path })
    const remote = await second.evaluate(async ({ paths, admin, fileId, shelfPath }) => {
      const { openOutbox } = await import(paths.outbox) as typeof import('../../web/src/local/outbox.ts')
      const { createSessionClient } = await import(paths.client) as typeof import('../../web/src/platform/session-client.ts')
      const db = await openOutbox()
      if (await db.active() !== null) throw new Error('unexpected active owner')
      const path = '/api/v1/files/' + fileId + '/content'
      const before = (await fetch(path)).status
      const client = createSessionClient()
      const account = await client.login(admin.login, admin.password)
      const catalog = client.bindSourceBrowser(account)
      const firstPage = await catalog.list({ limit: 1 })
      if (!firstPage.nextCursor) throw new Error('Expected two sources')
      const lastPage = await catalog.list({ limit: 1, after: firstPage.nextCursor })
      const rows = [...firstPage.items, ...lastPage.items]
      if (lastPage.nextCursor || rows.length !== 2 || rows[0]!.sourceId === rows[1]!.sourceId) {
        throw new Error('Invalid cross-profile pagination')
      }
      const details = await Promise.all(rows.map(({ sourceId, version }) => catalog.read({ sourceId, version })))
      const text = details.find(item => item?.source.kind === 'text')?.source
      const original = details.find(item => item?.source.kind === 'managed')
      const slot = original?.files[0]
      if (text?.kind !== 'text' || slot?.state !== 'verified' || slot.fileId !== fileId) {
        throw new Error('Missing content in pinned source details')
      }
      const response = await fetch(path)
      const bytes = Array.from(new Uint8Array(await response.arrayBuffer()))
      await client.current()
      const stale = await catalog.list({}).then(() => 'accepted', error => error.code)
      const renewed = client.bindSourceBrowser(account)
      const reused = await renewed.list({ after: firstPage.nextCursor })
        .then(() => 'accepted', error => error.code)
      const { mountSourceShelf } = await import(shelfPath) as typeof import('../../web/src/platform/SourceShelf.tsx')
      const host = document.createElement('main')
      document.body.append(host)
      const lifetime = new AbortController()
      mountSourceShelf(host, { catalog: renewed, onLock: () => queueMicrotask(() => lifetime.abort()) }, lifetime.signal)
      return { before, status: response.status, bytes, text: text.text, stale, reused }
    }, { paths, admin, fileId, shelfPath: '/shelf.js' })
    assert.deepEqual(remote, { before: 401, status: 200, bytes: [97, 98, 99],
      text: '离线合成记录', stale: 'STALE_SESSION', reused: 'INVALID_INPUT' })
    second.setDefaultTimeout(8000)
    const shelf = second.getByRole('region', { name: '来源库' })
    await shelf.getByRole('button', { name: /离线合成记录/ }).click()
    const dialog = second.getByRole('dialog')
    await dialog.getByText('离线合成记录', { exact: true }).waitFor()
    await second.keyboard.press('Escape')
    await shelf.getByRole('button', { name: /1 份原件/ }).click()
    await dialog.getByText(/已核验/).waitFor()
    assert.equal(await dialog.locator('code').textContent(), file.sha256)
    const foreign = await fixture.app.inject({
      method: 'GET', url: '/api/v1/files/' + fileId + '/content', headers: { cookie: fixture.beta.cookie },
    })
    assert.equal(foreign.statusCode, 404)
    console.log('PASS Edge / HTTPS / IDB / PostgreSQL: offline save, one PUT, ten receipt checks, six pinned source comparisons, K3 response loss, wrong history, A11 replay, paged readback, generation isolation, visible text and file digest')
  } finally {
    try { await browser?.close() } finally {
      try { await api.close() } finally { await fixture.close() }
    }
  }
}

const db = cluster('test', true)
if (!db.control('start')) throw new Error('Test cluster already in use')
try {
  await bootstrap(db)
  await run()
} finally { db.control('stop') }
