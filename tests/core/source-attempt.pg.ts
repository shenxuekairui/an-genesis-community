import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import { buildIntakeManifest, toCreateSources } from '../../web/src/features/intake-files/index.ts'
import { prepareOriginals } from '../../web/src/local/originals.ts'
import { prepareReference } from '../../web/src/local/reference-proof.ts'
import { runSourceAttempt } from '../../web/src/local/source-attempt.ts'
import { checkpointReplay, replayKeyCount, restoreReplay, startReplay } from '../../web/src/local/source-replay.ts'
import { createSessionClient } from '../../web/src/platform/session-client.ts'
import { sourceFixture } from './source-fixture.ts'

test('reconcile a committed PUT after switching cookies, then prove the exact linked revision', async () => {
  const fixture = await sourceFixture()
  const { app, origin, alpha, beta } = fixture
  let active = alpha
  const puts: { key: string | undefined, status: number }[] = []
  const checks: number[] = []
  const connect = () => createSessionClient(async (url, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers))
    const payload = init?.body instanceof Blob ? Buffer.from(await init.body.arrayBuffer()) : init?.body
    const method = init?.method
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'GET') throw new Error('method')
    const response = await app.inject({
      method, url: String(url), headers: { ...headers, origin, cookie: active.cookie },
      ...(typeof payload === 'string' || Buffer.isBuffer(payload) ? { payload } : {}),
    })
    if (method === 'PUT') {
      puts.push({ key: headers['idempotency-key'], status: response.statusCode })
      if (puts.length === 1) throw new Error('simulated loss after server commit')
    }
    if (String(url).endsWith('/receipt?version=1')) checks.push(response.statusCode)
    const csrf = response.headers['x-csrf-token']
    return new Response(response.body, {
      status: response.statusCode, headers: typeof csrf === 'string' ? { 'X-CSRF-Token': csrf } : {},
    })
  })

  try {
    const client = connect()
    const account = await client.current()
    const draftId = randomUUID()
    const address = { instanceId: 'test', userId: account.userId, spaceId: account.spaceId, draftId, version: 1 }
    const signal = new AbortController().signal
    const bytes = Buffer.from([0, 255, 128, 13, 10, 42])
    const file = new File([bytes], '合成原件.bin', { type: 'application/octet-stream' })
    const localFileId = randomUUID()
    const plan = toCreateSources(await buildIntakeManifest([{ kind: 'managed', file, localFileId }]))
    const draft = { draftId, expectedVersion: 0, text: '合成手记', files: plan.managed!.files, external: [] }
    const { input, blobs } = await prepareOriginals(draft, new Map([[localFileId, file]]), account.maxFileBytes, signal)
    const keys = Array.from({ length: replayKeyCount(input) }, () => randomUUID())
    let saved = await checkpointReplay(address, startReplay(input, keys))
    const host: Parameters<typeof runSourceAttempt>[2] = {
      account, client, signal, owns: () => true,
      read: async (_, id) => blobs.get(id),
      replace: async (_, expected, next) => {
        if (expected !== saved.digest) return false
        saved = structuredClone(next)
        return true
      },
    }
    const run = () => runSourceAttempt(address, saved, host)
    await expect(run()).rejects.toThrow('NETWORK_INTERRUPTED')
    expect(puts).toEqual([{ key: keys[2], status: 200 }])
    const pending = await restoreReplay(address, saved)
    expect(pending.receipts[1]!.files[0]!.state).toBe('pending')
    const before = structuredClone(saved)

    // Another tab changed the cookie. The old binding must expire and
    // even a newly authenticated beta cannot take over alpha's journal.
    active = beta
    await expect(run()).rejects.toMatchObject({ status: 401, code: 'SESSION_EXPIRED', details: undefined })
    const other = connect()
    host.client = other
    host.account = await other.current()
    await expect(run()).rejects.toThrow('STALE_SESSION')
    expect(saved).toEqual(before)
    expect(checks).toEqual([401])

    active = alpha
    const resumed = connect()
    host.client = resumed
    host.account = await resumed.current()
    const received = await run()
    expect(checks).toEqual([401, 200, 200])
    expect(puts).toHaveLength(1)
    const journal = await restoreReplay(address, saved)
    expect(received.refs).toEqual(pending.receipts.map(({ sourceId, version }) => ({ sourceId, version })))
    const slot = journal.receipts[1]!.files[0]!
    expect(slot.state).toBe('verified')
    const download = (actor: typeof alpha) => app.inject({
      method: 'GET', url: '/api/v1/files/' + slot.fileId + '/content',
      headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf },
    })
    expect((await download(alpha)).rawPayload).toEqual(bytes)
    expect((await download(beta)).statusCode).toBe(404)

    const record = await resumed.request<RecordReceipt>('/records', {
      method: 'POST', operationId: randomUUID(), body: { kind: 'note', body: '目标记录' },
    })
    const target = { id: record.recordId, baseVersion: record.version }
    const proof = prepareReference(journal, keys.slice(0, 2), [target], randomUUID())
    const link = () => resumed.request('/record-commands', {
      method: 'POST', operationId: proof.key, body: proof.command,
    })
    const first = await link()
    const path = '/records/' + target.id
    await resumed.request(path, {
      method: 'PATCH', operationId: randomUUID(), body: { baseVersion: 2, changes: { sourceRefs: [] } },
    })
    const replay = await link()
    expect(replay).toEqual(first)
    const history = await resumed.request<{ items: unknown[] }>(path + '/revisions')
    expect(history.items).toHaveLength(3)
    expect(proof.verify(replay, new Map([[target.id, history]])))
      .toEqual([expect.objectContaining({ recordId: target.id, version: 2 })])
    expect(await resumed.request(path)).toMatchObject({ version: 3, sourceRefs: [] })
    active = beta
    await expect(other.request(path + '/revisions')).rejects.toMatchObject({ status: 404 })
  } finally {
    await fixture.close()
  }
})
