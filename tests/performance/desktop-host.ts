// Host only. The caller owns the exclusive recovery slot, the sample plan
// and the observations. Importing this file does not start a browser or PG.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { createServer as reserve } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type BrowserContext, type Page } from '@playwright/test'
import pg from 'pg'
import { withRecoveryCluster } from '../../infra/local/cluster.ts'
import { bootstrap, identityPool, migrate } from '../../infra/local/database.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { serveWeb } from '../../server/src/platform/web-resources.ts'
import { testHostname, trialTls } from '../core/fixed-test-tls.ts'
import { fillPrivate } from '../core/private-field.ts'
import { origin as seedOrigin, prepareWorkload, type Workload } from './local-workload.ts'
import { desktopOrganizer } from './desktop-organizer.ts'
import { installUploadProbe, uploadBytes } from './desktop-upload.ts'

export type DesktopWorkload = Pick<Workload, 'fixture' | 'metadata' | 'primary' | 'other'> & {
  browserVersion: string
  restart(signal?: AbortSignal): Promise<Page>
  background(lifetime: AbortSignal): Promise<Page>
  organizer?: Pick<ReturnType<typeof desktopOrganizer>, 'revision' | 'beginOrganizer'>
}
type Consume<T> = (work: DesktopWorkload) => Promise<T>
type Account = { login: string, password: string }
const loopback = '127.0.0.1'
const viewport = { width: 1440, height: 900 }

class DesktopFailure extends Error {}

// Read only the offline Web target of npm run build:web. Neither Vite nor a
// directory server is involved. serveWeb applies the production CSP and MIME types.
async function resources() {
  const root = fileURLToPath(new URL('../../web/.local/offline', import.meta.url))
  const assets = join(root, 'assets')
  for (const dir of [root, assets]) assert((await lstat(dir)).isDirectory() && await realpath(dir) === dir)
  const files = new Map<string, Buffer>()
  for (const name of ['index.html', 'sw.js', ...(await readdir(assets)).map(name => 'assets/' + name)]) {
    assert(/^(?:index\.html|sw\.js|assets\/[\w-]+\.(?:js|css))$/.test(name))
    const file = join(root, name)
    const stat = await lstat(file)
    assert(stat.isFile() && stat.nlink === 1)
    files.set('/' + name, await readFile(file))
  }
  return files
}

async function freePort() {
  const socket = reserve()
  socket.listen(0, loopback)
  await once(socket, 'listening')
  try {
    const address = socket.address()
    assert(address && typeof address !== 'string')
    return address.port
  } finally {
    socket.close()
    await once(socket, 'close')
  }
}

type Mark = (name: string) => void
async function signIn(page: Page, origin: string, admin: Account, work: Workload, mark: Mark) {
  mark('home')
  const home = await page.goto(origin)
  if (!home?.ok() || page.url() !== origin + '/') throw new DesktopFailure('G34_WEB_ENTRY')
  mark('login-form')
  await fillPrivate(page.getByLabel('账号', { exact: true }), admin.login)
  await fillPrivate(page.getByLabel('密码', { exact: true }), admin.password)
  mark('session')
  const [login, preferences] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + '/api/v1/sessions' && r.request().method() === 'POST'),
    page.waitForResponse(r => r.url() === origin + '/api/v1/preferences' && r.request().method() === 'GET'),
    page.getByRole('button', { name: '登录', exact: true }).click(),
  ])
  if (login.status() !== 200 || !work.matchesPrimary(await login.json()) ||
      preferences.status() !== 200 || (await preferences.json()).aiEnabled !== false) {
    throw new DesktopFailure('G34_WEB_SESSION')
  }
  mark('offline-ready')
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
  mark('navigation')
  const catalog = page.getByRole('navigation', { name: '实验手记' })
    .getByRole('button', { name: '记录与日历', exact: true })
  await catalog.waitFor()
  if (!await catalog.isEnabled()) throw new DesktopFailure('G34_WEB_NOT_READY')
}

async function desktop<T>(origin: string, pin: string, admin: Account, work: Workload,
  signal: AbortSignal, consume: Consume<T>, mark: Mark) {
  signal.throwIfAborted()
  // Only the synthetic hostname bypasses the proxy. Background requests
  // outside Playwright's routing go to a loopback TLS listener that cannot
  // forward HTTP or CONNECT. No change to system proxy or certificate trust.
  const browser = await chromium.launch({ channel: 'msedge', headless: true, args: [
    '--ignore-certificate-errors-spki-list=' + pin,
    '--proxy-server=http://127.0.0.1:' + new URL(origin).port,
    '--proxy-bypass-list=<-loopback>;' + new URL(origin).host,
    '--host-resolver-rules=MAP ' + testHostname + ' 127.0.0.1, MAP * ~NOTFOUND',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ] })
  const lifetime = new AbortController()
  const live = AbortSignal.any([signal, lifetime.signal])
  let current: BrowserContext | undefined
  let closing = Promise.resolve()
  let pending: Promise<Page> | undefined
  let fault: DesktopFailure | undefined
  function fail(code: string) {
    fault ??= new DesktopFailure(code)
    lifetime.abort()
  }
  function check() {
    if (fault) throw fault
    if (live.aborted) throw new DesktopFailure('G34_DESKTOP_STOPPED')
  }
  function closePage() {
    if (current) {
      const context = current
      current = undefined
      closing = context.close().catch(() => fail('G34_CONTEXT_CLOSE'))
    }
    return closing
  }
  const interrupt = () => { void closePage() }
  // Playwright routing disables the browser HTTP cache. It does not supply
  // Web/API responses or replace the app's own service worker and CacheStorage.
  async function login(context: BrowserContext, stop: AbortSignal) {
    context.setDefaultTimeout(10_000)
    stop.throwIfAborted()
    await context.route(url => url.origin !== origin, async route => {
      await route.abort('blockedbyclient').catch(() => {})
      fail('G34_OUTBOUND_BLOCKED')
    })
    await context.routeWebSocket('**/*', async socket => {
      await socket.close().catch(() => {})
      fail('G34_SOCKET_BLOCKED')
    })
    const page = await context.newPage()
    page.on('pageerror', () => fail('G34_PAGE_ERROR'))
    page.on('crash', () => fail('G34_PAGE_CRASH'))
    await signIn(page, origin, admin, work, mark)
    check()
    stop.throwIfAborted()
    return page
  }
  // One separate login and local store per background transfer. Restarting
  // the foreground must not dispose any in-flight request on these pages.
  async function background(step: AbortSignal) {
    const stop = AbortSignal.any([live, step])
    stop.throwIfAborted()
    const context = await browser.newContext({ viewport, acceptDownloads: false })
    const close = () => { void context.close().catch(() => fail('G34_CONTEXT_CLOSE')) }
    stop.addEventListener('abort', close, { once: true })
    context.once('close', () => stop.removeEventListener('abort', close))
    try {
      return await login(context, stop)
    } catch {
      await context.close().catch(() => fail('G34_CONTEXT_CLOSE'))
      check()
      throw new DesktopFailure('G34_BACKGROUND_LOGIN')
    }
  }
  async function start(step?: AbortSignal) {
    const stop = step ? AbortSignal.any([live, step]) : live
    try {
      await closePage()
      check()
      stop.throwIfAborted()
      const context = await browser.newContext({ viewport, acceptDownloads: false })
      current = context
      step?.addEventListener('abort', interrupt, { once: true })
      try {
        return await login(context, stop)
      } finally { step?.removeEventListener('abort', interrupt) }
    } catch (error) {
      await closePage()
      check()
      if (error instanceof DesktopFailure) throw error
      throw new DesktopFailure(stop.aborted ? 'G34_RESTART_CANCELLED' : 'G34_WEB_LOGIN')
    }
  }
  async function restart(step?: AbortSignal) {
    check()
    if (pending) throw new DesktopFailure('G34_RESTART_BUSY')
    pending = start(step)
    try { return await pending } finally { pending = undefined }
  }
  live.addEventListener('abort', interrupt, { once: true })
  browser.on('disconnected', () => { if (!live.aborted) fail('G34_EDGE_DISCONNECTED') })
  try {
    check()
    const { fixture, metadata, primary, other } = work
    const value = await consume({ fixture, metadata, primary, other, browserVersion: browser.version(), restart, background })
    check()
    return value
  } catch (error) {
    throw fault ?? error
  } finally {
    lifetime.abort()
    live.removeEventListener('abort', interrupt)
    try {
      await pending?.catch(() => {})
      await closePage()
      if (fault) throw fault
    } finally { await browser.close() }
  }
}

// The API fixture's withHost is already ready when its callback runs. It
// cannot mount serveWeb or share a storage root with another listener. Use
// the same disposable cluster and writer, closing the seed app before Edge.
export async function withDesktopWorkload<T>(signal: AbortSignal, consume: Consume<T>, mark: Mark = () => {},
  rehearsal: boolean | 'large-upload' | 'offline-organizer' | 'combined' | 'operation-series' = false) {
  const series = rehearsal === 'operation-series'
  const upload = series || rehearsal === 'large-upload' || rehearsal === 'combined'
  const organize = series || rehearsal === 'offline-organizer' || rehearsal === 'combined'
  let phase = 'G34_WEB_BUILD'
  const result: { done?: { value: T } } = {}
  try {
    signal.throwIfAborted()
    // Playwright's debug output can include the value passed to fill().
    if ((process.env.PWDEBUG && process.env.PWDEBUG !== '0') || /(^|[\s,])(pw:|\*)/.test(process.env.DEBUG ?? '')) {
      throw new DesktopFailure('G34_DEBUG_ENABLED')
    }
    const files = await resources()
    phase = 'G34_TLS'
    const tls = trialTls()
    const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
    const pin = createHash('sha256').update(spki).digest('base64')
    const admin = { login: 'test-' + randomUUID(), password: randomUUID() }
    phase = 'G34_RECOVERY_CLUSTER'
    signal.throwIfAborted()
    await withRecoveryCluster(async local => {
      await bootstrap(local)
      await migrate(local)
      const owner = new pg.Pool(local.owner)
      try {
        let lost = false
        owner.on('error', () => { lost = true })
        const pool = identityPool(local, () => { lost = true })
        try {
          const settings = {
            pool, limits: { promptBytes: 25 * 1048576, maxFileBytes: 100 * 1048576, inviteDays: 7 },
            storage: { root: local.blobs, quotaBytes: upload ? (series ? 24 : 4) * uploadBytes : 4194304, freeReserveBytes: 0,
              maxFileBytes: upload ? uploadBytes : 8192 },
          }
          phase = 'G34_LOAD'
          const app = createServer()
          let work: Workload
          try {
            await app.register(identityRoutes, { ...settings, origin: seedOrigin, prefix: '/api/v1' })
            await app.ready()
            work = await prepareWorkload({ app, owner, pool }, signal, admin, !!rehearsal)
          } finally { await app.close() }
          signal.throwIfAborted()
          if (lost) throw new DesktopFailure('G34_PG_DISCONNECTED')
          phase = 'G34_WEB_HOST'
          const port = await freePort()
          signal.throwIfAborted()
          const host = testHostname + ':' + port
          const origin = 'https://' + host
          const localModel = organize ? desktopOrganizer(origin, work.matchesPrimary) : undefined
          const api = secureApi({ ...settings, origin, ...localModel?.options }, tls)
          try {
            if (upload) installUploadProbe(api)
            api.addHook('onRequest', async (request, reply) => {
              if (request.headers.host !== host) return reply.code(421).send()
            })
            serveWeb(api, randomUUID(), files)
            await api.listen({ host: loopback, port })
            phase = 'G34_DESKTOP'
            const run: Consume<T> = localModel ? desk => consume({
              ...desk, organizer: { beginOrganizer: localModel.beginOrganizer, revision: localModel.revision },
            }) : consume
            result.done = { value: await desktop(origin, pin, admin, work, signal, run, mark) }
            phase = 'G34_CLEANUP'
          } finally { await api.close() }
          if (lost) throw new DesktopFailure('G34_PG_DISCONNECTED')
        } finally { await pool.end() }
      } finally { await owner.end() }
    })
    assert(result.done)
    signal.throwIfAborted()
    return result.done.value
  } catch (error) {
    // Never forward Playwright diagnostics, request bodies, tokens or PG paths.
    if (error instanceof DesktopFailure) throw error
    throw new DesktopFailure(signal.aborted ? 'G34_DESKTOP_STOPPED' : phase)
  }
}
