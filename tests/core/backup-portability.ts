import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import type { BackupReady, RestoreCompleted } from '../../contracts/recovery.ts'
import type { RestoreEvidence } from '../../contracts/restore-snapshot.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { readInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import { buildRestoreEvidence, readPendingExternal } from '../../server/src/recovery/restore-evidence.ts'
import { planRestoreIds } from '../../server/src/recovery/restore-ids.ts'
import { checkBackup } from '../portability/backup.ts'
import { check } from '../portability/check.ts'
import type { sourceFixture } from './source-fixture.ts'

type Pin = Pick<BackupReady, 'bytes' | 'sha256'>
type Fixture = Awaited<ReturnType<typeof sourceFixture>>

// The CLI's real file mode takes an independently issued receipt. Never derive
// the expected digest from the copy, and never follow a locator in its JSON.
export async function checkIssuedCopy(path: string, pin: Pin, evidence?: RestoreEvidence) {
  const args = [path, String(pin.bytes), pin.sha256]
  if (evidence) {
    const sidecar = path + '.json'
    await writeFile(sidecar, JSON.stringify(evidence), { flag: 'wx', mode: 0o600 })
    args.push(sidecar)
  }
  const result = check(args)
  if (result.status !== 'copy-verified') assert.fail('D07 independent check failed: ' + result.code)
  assert.equal(result.format, 'eln-backup/1')
  assert.equal(result.bytes, pin.bytes)
  assert.equal(result.reconciliation, evidence ? 'evidence-matched' : 'not-supplied')
  return result
}

export async function checkWebCopy(path: string, job: BackupReady, bytes: Buffer) {
  const report = await checkIssuedCopy(path, job)
  assert.equal(report.sources, 3)
  assert.equal(report.sourceVersions, 4)
  assert.equal(report.records, 1)
  assert.equal(report.revisions, 2)
  assert.equal(report.verifiedFiles, 1)
  assert.equal(report.externalToCheck, 2)
  assert.deepEqual(report.warnings, ['EXTERNAL_FILES_NEED_REVIEW'])

  // Change only throwaway buffers. The only physical original immediately
  // precedes the 32-byte trailer. The actual download remains untouched.
  const bad = Buffer.from(bytes)
  bad.write('eln-backup/2\n')
  assert.deepEqual(checkBackup(bad, job), { status: 'failed', code: 'UNSUPPORTED_FORMAT' })
  assert.deepEqual(checkBackup(bytes.subarray(0, -33), job), { status: 'failed', code: 'SIZE_MISMATCH' })
  const damaged = Buffer.from(bytes)
  damaged[damaged.length - 33] = damaged[damaged.length - 33]! ^ 1
  assert.deepEqual(checkBackup(damaged, job), { status: 'failed', code: 'ORIGINAL_DIGEST_1' })
  const wrong = (job.sha256[0] === '0' ? '1' : '0') + job.sha256.slice(1)
  assert.deepEqual(check([path, String(job.bytes), wrong]), { status: 'failed', code: 'RECEIPT_DIGEST' })
  return report
}

// This fixture has one writer, one note and one file. Bind the observed
// identities by source kind and revision number, independently of row order,
// body text and digests. Never substitute a mapped inventory for a DB reread.
function observed(data: Inventory) {
  assert.equal(data.records.heads.length, 1)
  assert.equal(data.sources.heads.length, 3)
  assert.equal(data.sources.versions.length, 4)
  assert.equal(data.sources.files.length, 1)
  const revisions = data.records.revisions
  assert.deepEqual(revisions.map(r => r.snapshot.version), [1, 2])
  const authors = new Set([...data.sources.versions, ...revisions].map(r => r.authorId))
  assert.equal(authors.size, 1)
  const sources = (['managed', 'text', 'external'] as const).map(kind => {
    const rows = data.sources.versions.filter(r => r.detail.source.kind === kind)
    assert.deepEqual(rows.map(r => r.detail.version), kind === 'external' ? [1, 2] : [1])
    assert.equal(new Set(rows.map(r => r.detail.sourceId)).size, 1)
    return rows[0]!.detail
  })
  const slot = sources[0]!.files[0]!
  assert.equal(slot.fileId, data.sources.files[0]!.fileId)
  const ids = [
    { kind: 'actor', id: revisions[0]!.authorId },
    { kind: 'record', id: data.records.heads[0]!.recordId },
    ...sources.map(s => ({ kind: 'source' as const, id: s.sourceId })),
    ...revisions.map(r => ({ kind: 'revision' as const, id: r.snapshot.revisionId })),
    { kind: 'file', id: slot.fileId },
  ] as const
  return { ids, slot: slot.localFileId, operations: revisions.map(r => r.operationId), external: sources[2]!.sourceId }
}

export async function checkRestoredCopy(fixture: Fixture, originals: string, path: string, job: BackupReady,
  before: Inventory, receipt: RestoreCompleted, initial: Awaited<ReturnType<typeof checkWebCopy>>) {
  const { after, pending } = await authorized(fixture.pool, fixture.alpha.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    const after = await readInventory(db, originals, new AbortController().signal)
    return { after, pending: await readPendingExternal(db) }
  })
  const original = observed(before), saved = observed(after)
  assert.notEqual(saved.slot, original.slot)
  assert.deepEqual(pending, [1, 2].map(version => ({ sourceId: saved.external, version })))
  // planRestoreIds consumes one private upload slot immediately after each file.
  const allocated = [...saved.ids.map(row => row.id), saved.slot, ...saved.operations]
  const plan = planRestoreIds(original.ids, () => allocated.shift()!, {
    operationIds: original.operations, eventIds: [],
  })
  assert.equal(allocated.length, 0)
  const evidence = buildRestoreEvidence(plan, before, after, pending)
  assert.equal(evidence.mapping.length, receipt.remapped)
  assert.deepEqual(evidence.after.counts, receipt.counts)
  assert.equal(receipt.verifiedFiles, initial.verifiedFiles)
  assert.equal(receipt.externalToCheck, initial.externalToCheck)
  const verified = await checkIssuedCopy(path, job, evidence)
  assert.deepEqual(verified, { ...initial, reconciliation: 'evidence-matched' })
}
