import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import { isSampleEvent, type SampleCommand, type SampleEvent, type SampleState } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Page = { items: SampleState[], next: string | null }
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const events = '/sample-events'
const validate = '/restores/validate'

function transport({ app, origin, alpha }: Fixture) {
  return async (path: string, status: number, payload?: object, key = randomUUID(), actor = alpha) => {
    const reply = await app.inject({
      method: payload ? 'POST' : 'GET', url: '/api/v1' + path,
      headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
        ...(Buffer.isBuffer(payload) && {
          'content-type': 'application/octet-stream', 'content-length': String(payload.length),
          'x-backup-sha256': digest(payload),
        }),
      }, ...(payload && { payload }),
    })
    expect(reply.statusCode, path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    return reply
  }
}

async function clearSamples({ owner, alpha }: Fixture) {
  for (const table of ['sample_parents', 'sample_states', 'sample_events']) {
    await owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
  }
}

test('a samples-only backup restores both children and the historical state of their consumed parent', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'sample-restore-')))
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const { alpha, beta, owner } = fixture
    const send = transport(fixture)
    const keys: string[] = []
    async function write(body: SampleCommand, key = randomUUID()) {
      keys.push(key)
      const event = (await send(events, 201, body, key)).json<SampleEvent>()
      expect(isSampleEvent(event)).toBe(true)
      expect(event.command).toEqual(body)
      return event
    }
    const value = { label: '合成父项', state: '分装前' }
    const created = await write({ action: 'create', value })
    const parent = { sampleId: created.outputs[0]!.sampleId, version: 1 }
    const children = ['左', '右'].map(state => ({ label: '同名分装', state }))
    const split = await write({ action: 'split', parent, children })
    const moved = await write({ action: 'transfer', base: parent, value: { ...value, state: '转移后' }, reason: '移位' })
    const consume = { action: 'consume', base: { ...parent, version: 2 }, reason: '确认消耗', confirmed: true } as const
    await send(events, 400, { ...consume, confirmed: false })
    const key = randomUUID()
    const used = await write(consume, key)
    expect((await send(events, 201, consume, key)).json()).toEqual(used)
    await send(events, 409, consume)
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const bytes = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(bytes)).toBe(job.sha256)
    await send(validate, 404, bytes, randomUUID(), beta)
    // Isolate the sample-only nonempty check from the operation receipts.
    await owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', [alpha.spaceId, keys])
    expect((await send(validate, 409, bytes)).json().error.code).toBe('TARGET_NOT_EMPTY')
    expect((await send(events + '/' + split.eventId, 200)).json()).toEqual(split)
    await clearSamples(fixture)
    const probe = (await send(validate, 201, bytes)).json<RestoreValidated>()
    expect(probe.counts).toEqual({ objects: 4, versions: 6, links: 9, files: 0, external: 0 })
    expect((await send('/samples', 200)).json()).toEqual({ items: [], next: null })
    const command = { validationId: probe.validationId, confirmEmpty: true }
    await send('/restores', 404, command, randomUUID(), beta)
    const receipt = (await send('/restores', 201, command)).json<RestoreCompleted>()
    expect(receipt).toMatchObject({ counts: probe.counts, remapped: 4, stage: 'verified' })
    await send('/samples/' + parent.sampleId, 404)
    await send(events + '/' + split.eventId, 404)
    const first = (await send('/samples?limit=2', 200)).json<Page>()
    expect(first.items).toHaveLength(2)
    expect(first.next).toBe(first.items[1]!.sampleId)
    const last = (await send('/samples?limit=2&after=' + first.next, 200)).json<Page>()
    expect(last.next).toBeNull()
    expect(last.items).toHaveLength(1)
    const all = [...first.items, ...last.items]
    expect(new Set(all.map(s => s.sampleId)).size).toBe(3)
    const old = [created, split, moved, used].flatMap(e => [e.eventId, ...e.outputs.map(s => s.sampleId)])
    for (const row of all) {
      expect(old).not.toContain(row.sampleId)
      expect(old).not.toContain(row.eventId)
    }
    const head = all.find(s => s.consumed)!
    expect(head).toMatchObject({ label: value.label, state: '转移后', version: 3 })
    const path = '/samples/' + head.sampleId + '?version=1'
    const original = (await send(path, 200)).json<SampleState>()
    expect(original).toMatchObject({ ...value, sampleId: head.sampleId, version: 1, consumed: false })
    expect(old).not.toContain(original.eventId)
    const pair = children.map(child => all.find(s => s.state === child.state && !s.consumed)!)
    const eventPath = events + '/' + pair[0]!.eventId
    const restored = (await send(eventPath, 200)).json<SampleEvent>()
    expect(isSampleEvent(restored)).toBe(true)
    expect(restored.command).toEqual({ action: 'split', parent: { sampleId: head.sampleId, version: 1 }, children })
    expect(restored.outputs).toEqual(pair)
    expect((await send('/samples', 200, undefined, randomUUID(), beta)).json()).toEqual({ items: [], next: null })
    await send(path, 404, undefined, randomUUID(), beta)
    await send(eventPath, 404, undefined, randomUUID(), beta)
  } finally {
    try {
      if (fixture) {
        await clearSamples(fixture)
        await fixture.owner.query('DELETE FROM space_authors WHERE space_id=$1 AND account_id IS NULL', [fixture.alpha.spaceId])
      }
    } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
