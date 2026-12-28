import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import pg from 'pg'
import { fixedHost } from '../../server/src/platform/fixed-host.ts'
import { testHostname, trialTls } from './fixed-test-tls.ts'

const tls = trialTls()
const host = testHostname + ':9443'
const instanceId = randomUUID()
function setup() {
  // No database connection or service binding in this test.
  const config = {
    pool: new pg.Pool({ host: '127.0.0.1' }), origin: 'https://' + host, instanceId,
    limits: { maxFileBytes: 4096, promptBytes: 1024, inviteDays: 7 },
    storage: { root: 'originals', quotaBytes: 8192, freeReserveBytes: 0, maxFileBytes: 4096 },
    backup: { backupRoot: 'copies', quotaBytes: 8192,
      limits: { maxPackedBytes: 4096, maxExpandedBytes: 8192, maxEntries: 16, maxManifestBytes: 2048 },
      restore: { uploadRoot: 'upload', stagingRoot: 'stage', journalRoot: 'journal', quotaBytes: 8192 } },
  }
  const resources = new Map([
    ['/index.html', Buffer.from('synthetic web')], ['/sw.js', Buffer.from('synthetic worker')],
    ['/assets/main.js', Buffer.from('synthetic entry')], ['/assets/main.css', Buffer.from('synthetic styles')],
  ])
  return { config, resources }
}

test('fixed host serves one immutable Web build, with the same authority for its instance and API', async () => {
  const { config, resources } = setup()
  const app = fixedHost(config, tls, resources)
  try {
    resources.get('/index.html')!.fill(0)
    const get = (url: string, authority = host) => app.inject({ method: 'GET', url, headers: { host: authority } })
    expect((await get('/')).body).toEqual('synthetic web')
    expect((await get('/sw.js')).body).toEqual('synthetic worker')
    expect((await get('/assets/main.css')).headers['content-type']).toContain('text/css')
    const instance = await get('/web-instance')
    expect(instance.body).toEqual(instanceId)
    expect(instance.headers['cache-control']).toBe('no-store')
    expect((await get('/missing')).statusCode).toEqual(404)
    for (const path of ['/', '/web-instance', '/sw.js', '/api/v1/session']) {
      expect((await get(path, testHostname)).statusCode).toEqual(421)
    }
  } finally {
    await app.close()
    await config.pool.end()
  }
})

test('fixed host rejects a mismatched certificate and incomplete or non-public resources before binding', async () => {
  const { config, resources } = setup()
  try {
    expect(() => fixedHost({ ...config, origin: 'https://other.eln.test' }, tls, resources))
      .toThrow('INVALID_FIXED_CERTIFICATE')
    resources.set('/private-backups/one', Buffer.from('synthetic private'))
    expect(() => fixedHost(config, tls, resources)).toThrow('Unexpected web asset')
    resources.delete('/private-backups/one')
    resources.delete('/sw.js')
    expect(() => fixedHost(config, tls, resources)).toThrow('Incomplete web build')
  } finally { await config.pool.end() }
})
