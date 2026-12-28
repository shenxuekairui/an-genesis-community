import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { chromium, type Browser, type Page } from '@playwright/test'
import type { cluster } from '../../infra/local/cluster.ts'
import { identityPool } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'

const quotaBytes = 4194304
const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
const modelPath = /^\/api\/v1\/(?:ai|models|jobs|reports\/prose)(?:\/|$)/

async function endpoint() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  const closed = once(socket, 'close')
  socket.close()
  await closed
  assert(address && typeof address !== 'string')
  const host = 'localhost:' + address.port
  return { port: address.port, host, origin: 'https://' + host }
}

async function newPage(browser: Browser, origin: string, issues: Set<string>) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true })
  context.setDefaultTimeout(12000)
  context.on('page', page => {
    page.on('pageerror', () => issues.add('Page error'))
    page.on('crash', () => issues.add('Page crash'))
  })
  context.on('request', request => {
    if (modelPath.test(new URL(request.url()).pathname)) issues.add('Unexpected model request')
  })
  await context.route(url => url.origin !== origin, route => {
    issues.add('Unexpected external request')
    return route.abort('blockedbyclient')
  })
  await context.routeWebSocket('**/*', socket => {
    issues.add('Unexpected WebSocket')
    return socket.close()
  })
  return context.newPage()
}

// The caller owns the disposable database, its directories and all accounts.
// Keep every login in its own cookie jar, IndexedDB and service worker scope.
export async function withColdWeb(db: ReturnType<typeof cluster>,
  run: (open: () => Promise<Page>, origin: string) => Promise<void>): Promise<void> {
  assert.equal(db.mode, 'test')
  const root = dirname(db.blobs)
  const { port, host, origin } = await endpoint()
  const tls = localTls('test')
  const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(spki).digest('base64')
  const issues = new Set<string>()
  const pool = identityPool(db, () => issues.add('Database connection lost'))
  try {
    const api = secureApi({
      pool, origin, limits: { promptBytes: 25 * 1048576, maxFileBytes: 100 * 1048576, inviteDays: 7 },
      storage: { root: db.blobs, quotaBytes, freeReserveBytes: 0, maxFileBytes: 8192 },
      backup: { backupRoot: join(root, 'backup'), limits, quotaBytes,
        restore: { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
          journalRoot: join(root, 'journal'), quotaBytes } },
    }, tls)
    try {
      api.addHook('onRequest', async (request, reply) => {
        if (request.headers.host !== host) return reply.code(421).send()
        // Also catch service worker requests that bypass browser routing.
        if (modelPath.test(request.url.split('?')[0]!)) issues.add('Unexpected model request')
      })
      await attachWeb(api, randomUUID())
      await api.listen({ host: '127.0.0.1', port })
      const browser = await chromium.launch({ channel: 'msedge', headless: true, args: [
        '--ignore-certificate-errors-spki-list=' + pin, '--disable-background-networking',
        '--disable-component-update', '--disable-sync', '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--proxy-server=http://127.0.0.1:' + port, '--proxy-bypass-list=<-loopback>;' + host,
        '--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND',
      ] })
      try {
        await run(() => newPage(browser, origin, issues), origin)
      } finally {
        try { await Promise.all(browser.contexts().map(context => context.close())) }
        finally { await browser.close() }
      }
    } finally { await api.close() }
  } finally { await pool.end() }
  assert.deepEqual([...issues], [])
}
