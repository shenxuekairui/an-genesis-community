import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { session, sourceReceipt } from '../../contracts/core.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { isMeasurement } from '../../contracts/measurements.ts'
import { id, invitationReceipt } from '../../contracts/identity.ts'
import { initialize } from '../../server/src/identity/admin.ts'
import { login, withHost, type Host } from '../core/legacy-upgrade-host.ts'
import { fullSize, loadFixture, type Writer } from './fixture.ts'

// The seed writer always uses Fastify injection with the same synthetic
// origin as legacy-upgrade-host.login. Edge later uses its own HTTPS origin.
export const origin = 'https://localhost:8443'
const account = () => ({ login: 'test-' + randomUUID(), password: randomUUID() })
type Binding = Awaited<ReturnType<typeof login>>

// search-engine.ts recognizes a leading 1..6-letter code. The fixture's
// original G34- prefix contains digits, which would time a body substring.
export const displayCode = (text: string) => text.replace(/^G34-(?=\d{5}\b)/, 'PERF-')

function writer(binding: Binding, signal: AbortSignal, primary: boolean) {
  const recordIds = new Set<string>()
  const handles = new Set<string>([binding.session.spaceId, binding.session.userId])
  const counts = { records: 0, files: 0, measurements: 0 }
  function remember(value: unknown) {
    assert(Check(id, value) && !handles.has(value))
    handles.add(value)
  }
  function key(value: string) {
    assert(Check(id, value))
    return value as ReturnType<typeof randomUUID>
  }
  const port: Writer = {
    binding: Symbol(),
    async post(path, input, operation) {
      signal.throwIfAborted()
      const payload = path === '/records' && 'body' in input && typeof input.body === 'string'
        ? { ...input, body: displayCode(input.body) } : input
      const result: unknown = (await binding.send(path, 201, payload, key(operation))).json()
      if (path === '/records') {
        assert(Check(recordReceipt, result))
        remember(result.recordId)
        remember(result.runId)
        remember(result.revisionId)
        recordIds.add(result.recordId)
        counts.records++
        if (primary && counts.records % 1000 === 0) console.error('G34 records', counts.records)
      } else if (path === '/measurements') {
        assert(isMeasurement(result))
        remember(result.measurementId)
        counts.measurements++
      } else {
        assert(Check(sourceReceipt, result))
        remember(result.sourceId)
        for (const item of result.files) remember(item.fileId)
      }
      return result
    },
    async put(path, bytes, operation) {
      signal.throwIfAborted()
      assert(/^\/sources\/[a-f0-9-]{36}\/files\/[a-f0-9-]{36}$/.test(path))
      const response = await binding.send(path, 200, Buffer.from(bytes), key(operation))
      counts.files++
      return response.json()
    },
    async countRecords() {
      // Exhaust the real, account-scoped cursor. Check each returned record
      // against the actual creation receipts, not just a server-side total.
      const seen = new Set<string>()
      let after: string | null = null
      do {
        signal.throwIfAborted()
        const path: string = '/records?limit=100' + (after ? '&after=' + encodeURIComponent(after) : '')
        const page: { items: { recordId: string }[], nextCursor: string | null, distinctRunCount: number } =
          (await binding.send(path, 200)).json()
        assert.equal(page.distinctRunCount, recordIds.size)
        for (const row of page.items) {
          assert(recordIds.has(row.recordId) && !seen.has(row.recordId))
          seen.add(row.recordId)
        }
        after = page.nextCursor
        assert(after === null || (typeof after === 'string' && after.length > 0 && page.items.length === 100))
      } while (after)
      assert.equal(seen.size, recordIds.size)
      return seen.size
    },
  }
  return { port, handles, counts }
}

// Called once on a fresh recovery cluster, before any query sampling.
// The owner is used only for the empty-cluster check and first administrator.
export async function prepareWorkload(host: Host, signal: AbortSignal, admin: Parameters<typeof login>[1] = account(),
  rehearsal = false) {
  const { app, owner } = host
  signal.throwIfAborted()
  const { rows: [metadata] } = await owner.query<{ schema: number, indexes: number }>(
    "SELECT (SELECT count(*)::int FROM migrations) AS schema, " +
    "(SELECT count(*)::int FROM pg_indexes WHERE schemaname='public') AS indexes " +
    "WHERE current_database()='eln_test' AND NOT EXISTS (SELECT FROM users) AND NOT EXISTS (SELECT FROM records)")
  assert(metadata && metadata.schema >= 26)
  const guest = account()
  await initialize(owner, admin.login, admin.password)
  const alpha = await login(app, admin)
  const invitation: unknown = (await alpha.send('/invitations', 201, {})).json()
  assert(Check(invitationReceipt, invitation))
  const claimed = await app.inject({ method: 'POST', url: '/api/v1/invitations/claim',
    headers: { origin }, payload: { ...guest, token: invitation.token } })
  assert.equal(claimed.statusCode, 201)
  const guestSession: unknown = claimed.json()
  assert(Check(session, guestSession) && !guestSession.aiEnabled)
  const beta = await login(app, guest)
  assert(beta.session.spaceId === guestSession.spaceId && beta.session.spaceId !== alpha.session.spaceId)
  const primary = writer(alpha, signal, true)
  const other = writer(beta, signal, false)
  assert.equal(await primary.port.countRecords(), 0)
  assert.equal(await other.port.countRecords(), 0)
  const size = rehearsal ? 10 : fullSize
  const fixture = await loadFixture(primary.port, other.port, size)
  assert.equal(fixture.size, size)
  assert.deepEqual(primary.counts, { records: size, files: rehearsal ? 10 : 109, measurements: rehearsal ? 10 : 1009 })
  assert.deepEqual(other.counts, { records: 10, files: 10, measurements: 10 })
  for (const handle of other.handles) assert(!primary.handles.has(handle))
  signal.throwIfAborted()

  let active = alpha
  return {
    fixture, metadata, primary: primary.counts, other: other.counts,
    matchesPrimary(value: unknown) {
      return Check(session, value) && !value.aiEnabled &&
        value.spaceId === alpha.session.spaceId && value.userId === alpha.session.userId
    },
    async newSession() {
      active = await login(app, admin)
      assert.equal(active.session.spaceId, alpha.session.spaceId)
    },
    async query(path: '/search' | '/search/structured', body: object) {
      signal.throwIfAborted()
      // No operation key on read-only POSTs. Do not follow redirects or
      // take a base URL, database config, cookies or file paths from CLI.
      const headers = { origin, cookie: '__Host-eln=' + active.token, 'x-csrf-token': active.csrf }
      const started = performance.now()
      const response = await app.inject({ method: 'POST', url: '/api/v1' + path, headers, payload: body })
      const apiMs = performance.now() - started
      const crossed = [...other.handles].some(handle => response.body.includes(handle))
      return { apiMs, status: response.statusCode, crossed,
        noStore: response.headers['cache-control'] === 'no-store', json: () => response.json() as unknown }
    },
  }
}

export type Workload = Awaited<ReturnType<typeof prepareWorkload>>

// No host, connection string or test-root override. withHost uses only a new
// disposable withRecoveryCluster(), never resetTest() or the shared test DB.
export async function withLocalWorkload<T>(signal: AbortSignal, consume: (workload: Workload) => Promise<T>) {
  signal.throwIfAborted()
  const result = await withHost(async host => consume(await prepareWorkload(host, signal)))
  return result.value
}
