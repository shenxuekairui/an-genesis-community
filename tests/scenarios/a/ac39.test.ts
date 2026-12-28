import { expect, test } from 'vitest'
import { buildGoldenDeviceObservation, buildOfflineExpectationManifest } from './expectations.ts'
import { evaluateDeviceObservation } from './validator.ts'
import type { ObservedDeviceRun } from './types.ts'

const expected = buildOfflineExpectationManifest().device
const sample = buildGoldenDeviceObservation()
type Upgrade = ObservedDeviceRun['ac39']
const check = (ac39: Upgrade) => evaluateDeviceObservation(expected, { ...sample, ac39 })

function reject(ac39: Upgrade) {
  const result = check(ac39)
  expect(result.ok).toBe(false)
  expect(result.violations.map(entry => entry.code)).toContain('AC39_UPGRADE_INVARIANT_VIOLATED')
}

test('matching heads alone do not prove a receipt, a readable photo, intact history or a conflict', () => {
  const { before, after, usedUninstallReinstall } = sample.ac39
  reject({ before, after, usedUninstallReinstall } as Upgrade)
})

test('each side needs separate observations, independently of the other side', () => {
  for (const side of ['beforeEvidence', 'afterEvidence'] as const) {
    for (const field of ['receipts', 'pending', 'photos', 'histories', 'conflict']) {
      const value = structuredClone(sample.ac39)
      Reflect.deleteProperty(value[side], field)
      reject(value)
    }
  }
})

test('agreement between two incomplete or misbound observations is insufficient', () => {
  const mutations: Array<(e: Upgrade['beforeEvidence']) => void> = [
    e => { e.partitionAlias = 'someone-else' },
    e => { e.receipts = [] },
    e => { e.receipts.shift() },
    e => { e.receipts[0]!.revision-- },
    e => { e.receipts[0]!.textSha256 = 'a'.repeat(64) },
    e => { e.receipts[0]!.recordSha256 = e.receipts[1]!.recordSha256 },
    e => { e.receipts[0]!.receiptSha256 = e.receipts[1]!.receiptSha256 },
    e => { Object.assign(e.receipts[0]!, { state: 'local' }) },
    e => { e.pending.pop() },
    e => { e.pending[0]!.keySha256 = e.pending[1]!.keySha256 },
    e => { e.pending[0]!.draftId = e.receipts[0]!.draftId },
    e => { e.pending[0]!.revision++ },
    e => { e.photos = [] },
    e => { e.photos.shift() },
    e => { e.photos.splice(1) },
    e => { e.photos[0]!.localFileId = e.photos[1]!.localFileId },
    e => { e.photos[0]!.bytes++ },
    e => { e.photos[0]!.sha256 = 'b'.repeat(64) },
    e => { Object.assign(e.photos[0]!, { decodedMediaType: 'application/octet-stream' }) },
    e => { Object.assign(e.photos[0]!, { original: false }) },
    e => { e.photos[0]!.width = 0 },
    e => { e.histories.pop() },
    e => { e.histories[2]!.versions.splice(1, 1) },
    e => { e.histories[2]!.versions.reverse() },
    e => { e.histories[2]!.versions.at(-1)!.textSha256 = 'c'.repeat(64) },
    e => { e.conflict.recordSha256 = e.receipts[0]!.recordSha256 },
    e => { e.conflict.revision++ },
    e => { Object.assign(e.conflict, { state: 'confirmed' }) },
    e => { e.conflict.currentVersion = e.conflict.baseVersion },
    e => { e.conflict.currentRevisionSha256 = e.conflict.baseRevisionSha256 },
  ]
  for (const mutate of mutations) {
    const value = structuredClone(sample.ac39)
    mutate(value.beforeEvidence)
    mutate(value.afterEvidence)
    reject(value)
  }
})

test('a changed receipt, decoded original, older revision or unsent conflict cannot hide behind identical heads', () => {
  const mutations: Array<(e: Upgrade['afterEvidence']) => void> = [
    e => { e.receipts[0]!.receiptSha256 = 'a'.repeat(64) },
    e => { e.photos[1]!.height++ },
    e => { e.histories[2]!.versions[1]!.textSha256 = 'b'.repeat(64) },
    e => { e.histories[2]!.versions[1]!.entrySha256 = 'c'.repeat(64) },
    e => { e.conflict.localBodySha256 = 'd'.repeat(64) },
    e => { e.conflict.editSha256 = 'e'.repeat(64) },
    e => { e.conflict.currentRevisionSha256 = 'f'.repeat(64) },
  ]
  for (const mutate of mutations) {
    const value = structuredClone(sample.ac39)
    mutate(value.afterEvidence)
    reject(value)
  }
})

test('a v2 delivery cannot be rebound to a queued v3, even with a matching head digest', () => {
  const value = structuredClone(sample.ac39)
  for (const observed of [value.beforeEvidence, value.afterEvidence]) {
    const latest = observed.pending.find(item => item.draftId === observed.conflict.draftId)!
    const confirmed = observed.receipts.find(item => item.draftId === observed.conflict.draftId)!
    expect(confirmed.revision).toBe(2)
    expect(latest.revision).toBe(3)
    confirmed.revision = latest.revision
    confirmed.textSha256 = latest.textSha256
    observed.conflict.revision = latest.revision
  }
  reject(value)
})

test('unrecognized evidence fields are rejected without echoing values', () => {
  const value = structuredClone(sample.ac39)
  Object.assign(value.afterEvidence.pending[0]!, { operationKey: 'synthetic-raw-key' })
  reject(value)
  expect(JSON.stringify(check(value))).not.toContain('synthetic-raw-key')
})

test('receipts and queue are joined by identity, independent of report ordering', () => {
  const value = structuredClone(sample.ac39)
  value.after.drafts[1]!.pendingKeys.reverse()
  value.after.drafts.reverse()
  value.afterEvidence.pending.reverse()
  value.afterEvidence.photos.reverse()
  value.afterEvidence.histories.reverse()
  value.afterEvidence.receipts.reverse()
  expect(check(value)).toEqual({ ok: true, violations: [] })
})
