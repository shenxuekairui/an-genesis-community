import { expect, test } from 'vitest'
import { checkBackup } from './backup.ts'
import { frame, pin, sample } from './demo.ts'
import type { Inventory } from './inventory.ts'

type Decision = NonNullable<Inventory['rejections']>[number]
const key = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const stamp = (n: number) => '2026-12-24T03:00:00.' + String(n).padStart(6, '0') + 'Z'
const privateText = '合成决定不向外显示'

function scenario() {
  const { inventory: base, original } = sample(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  for (const { detail: { source } } of base.sources.versions) {
    if (source.kind === 'managed') Object.assign(source.files[0]!, { name: 'synthetic.png', mediaType: 'image/png' })
  }
  const sourceId = key(10)
  base.sources.heads.push({ sourceId, version: 2, createdAt: stamp(1) })
  for (const version of [1, 2]) {
    base.sources.versions.push({ authorId: key(9), detail: {
      sourceId, version, createdAt: stamp(version === 1 ? 1 : 9), parentVersion: version === 1 ? null : 1,
      note: null, files: [], source: { kind: 'text', text: version === 1 ? '甲🧪乙' : '新' },
    } })
  }
  const prior = base.records.revisions[0]!
  const updated = { ...prior.snapshot, version: 2, revisionId: key(11), body: '后续修订' }
  base.records.heads = [updated]
  base.records.revisions.push({ ...prior, snapshot: updated, action: 'edit', createdAt: stamp(9), operationId: key(12) })
  const rejected: Decision = {
    rejectionId: key(13), authorId: key(14), operationId: key(15), reason: privateText, committedAt: stamp(3),
    basis: {
      targetRef: { recordId: prior.snapshot.recordId, version: 1 },
      sourceRefs: [
        { sourceId, version: 1, locator: { kind: 'text', start: 1, end: 3 } },
        { sourceId: key(2), version: 2, locator: { kind: 'page', page: 1 } },
        { sourceId: key(2), version: 2, locator: { kind: 'region', page: 1, x: 0, y: 0, w: 1, h: 1 } },
      ],
    },
    reversal: { authorId: key(16), operationId: key(17), reason: '人工撤销', committedAt: stamp(4) },
  }
  const standalone: Decision = {
    rejectionId: key(18), authorId: key(14), operationId: key(19), reason: privateText, committedAt: stamp(8),
    basis: { sourceRefs: [structuredClone(rejected.basis.sourceRefs[0]!)], targetRef: null }, reversal: null,
  }
  const inventory: Inventory = { ...base, rejections: [rejected, standalone] }
  function verify() {
    // Reissue the test digests after every mutation, so negative cases
    // actually reach the independent inventory check.
    const bytes = frame(JSON.stringify(inventory), original)
    return checkBackup(bytes, pin(bytes))
  }
  return { rejected, standalone, inventory, verify }
}

type Fixture = ReturnType<typeof scenario>
function invalid(mutate: (data: Fixture) => void) {
  const data = scenario()
  mutate(data)
  expect(data.verify()).toEqual({ status: 'failed', code: expect.stringMatching(/^(INVENTORY|REJECTION_HISTORY)$/) })
}

test('accepts a historical target, Unicode excerpt, page and region, with or without reversal or target', () => {
  const { rejected, standalone, verify } = scenario()
  const outcome = verify()
  expect(outcome.status).toBe('copy-verified')
  expect(JSON.stringify(outcome)).not.toMatch(/合成决定|甲🧪乙|人工撤销|00000000/)
  // Equal timestamps are representable. Operations and event keys use
  // independent namespaces, and the two human writers may differ.
  rejected.reversal!.committedAt = rejected.committedAt
  standalone.operationId = rejected.rejectionId
  expect(verify().status).toBe('copy-verified')
})

test('the closed wire format never admits task data, authorization context, login fields or suggested values', () => {
  invalid(({ inventory }) => { inventory.rejections = [] })
  for (const name of ['origin', 'jobId', 'suggestionId', 'modelId', 'value', 'login', 'context', 'sessionId']) {
    invalid(({ rejected }) => { Object.assign(rejected, { [name]: privateText }) })
  }
  invalid(({ rejected }) => { Object.assign(rejected.basis, { context: privateText }) })
  invalid(({ rejected }) => { Object.assign(rejected.basis.targetRef!, { fieldVersionId: key(40) }) })
  invalid(({ rejected }) => { Object.assign(rejected.basis.sourceRefs[0]!.locator, { text: privateText }) })
  invalid(({ rejected }) => { Object.assign(rejected.reversal!, { jobId: key(40) }) })
  invalid(({ rejected }) => { Reflect.deleteProperty(rejected, 'reversal') })
  invalid(({ rejected }) => { Reflect.deleteProperty(rejected.basis, 'targetRef') })
})

test('rejects out-of-range locators, substituted or future versions, and ambiguous evidence', () => {
  invalid(({ rejected }) => { rejected.basis.sourceRefs.length = 0 })
  invalid(({ rejected }) => { rejected.basis.sourceRefs.push(structuredClone(rejected.basis.sourceRefs[0]!)) })
  invalid(({ rejected }) => { rejected.basis.targetRef!.version = 3 })
  invalid(({ rejected }) => { rejected.basis.targetRef!.version = 2 })
  invalid(({ rejected }) => { rejected.basis.targetRef!.recordId = key(90) })
  invalid(({ rejected }) => { rejected.basis.sourceRefs[0]!.version = 3 })
  invalid(({ rejected }) => { rejected.basis.sourceRefs[0]!.sourceId = key(2) })
  invalid(({ rejected }) => { rejected.basis.sourceRefs[0]!.locator = { kind: 'text', start: 0, end: 4 } })
  invalid(({ rejected }) => { rejected.basis.sourceRefs[0]!.locator = { kind: 'text', start: 1, end: 1 } })
  invalid(({ rejected }) => { rejected.basis.sourceRefs[1]!.locator = { kind: 'page', page: 2 } })
  invalid(({ rejected }) => { rejected.basis.sourceRefs[1]!.sourceId = key(10) })
  invalid(({ rejected }) => {
    rejected.basis.sourceRefs[1] = { sourceId: key(3), version: 1, locator: { kind: 'page', page: 1 } }
  })
  invalid(({ rejected }) => { Object.assign(rejected.basis.sourceRefs[2]!.locator, { x: 0.01 }) })
  invalid(({ rejected }) => { Object.assign(rejected.basis.sourceRefs[2]!.locator, { page: 2 }) })
})

test('validates both decision envelopes, event and operation identities and all six timestamp digits', () => {
  invalid(({ rejected }) => { rejected.authorId = 'synthetic-account' })
  invalid(({ rejected }) => { rejected.reversal!.authorId = '' })
  invalid(({ rejected }) => { rejected.operationId = 'synthetic-operation' })
  invalid(({ rejected }) => { rejected.reversal!.operationId = rejected.operationId })
  invalid(({ rejected }) => { rejected.rejectionId = 'synthetic-event' })
  invalid(({ rejected, standalone }) => { standalone.rejectionId = rejected.rejectionId })
  invalid(({ rejected, standalone }) => { standalone.operationId = rejected.reversal!.operationId })
  invalid(({ rejected }) => { rejected.operationId = key(7) })
  invalid(({ rejected }) => { rejected.reversal!.operationId = key(12) })
  invalid(({ rejected }) => { rejected.reason = '  ' })
  invalid(({ rejected }) => { rejected.reversal!.reason = '\u0000' })
  invalid(({ rejected }) => { rejected.committedAt = '2026-02-30T12:00:00.000000Z' })
  invalid(({ rejected }) => { rejected.reversal!.committedAt = '2026-12-24T03:00:01.000Z' })
  invalid(({ rejected }) => { rejected.reversal!.committedAt = stamp(2) })
  invalid(({ rejected }) => { rejected.committedAt = stamp(0) })
  invalid(({ rejected, inventory }) => {
    inventory.records.heads[0]!.events.push({ id: rejected.rejectionId, kind: 'note', body: '合成附注',
      occurred: { precision: 'unknown', localDate: null }, recordedAt: '2026-12-24T03:00:00.000Z' })
  })
  for (const key of ['runSamples', 'sampleEvents'] as const) {
    invalid(({ rejected, inventory }) => { inventory[key] = [{ snapshot: { eventId: rejected.rejectionId } }] })
  }
})
