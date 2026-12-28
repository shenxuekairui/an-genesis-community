import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { exampleRestoreEvidence } from '../../contracts/restore-snapshot.ts'
import { encodePackage } from '../../server/src/recovery/private-package.ts'
import { checkBackup } from './backup.ts'
import { check } from './check.ts'
import { frame, pin, sample } from './demo.ts'

function wire({ inventory, original } = sample()) {
  return frame(JSON.stringify(inventory), original)
}

test('formal K7 encoder and independent fixture agree, without running any database or restoration', async () => {
  const { inventory, original, evidence } = sample()
  const blocks: Buffer[] = []
  const limits = { maxPackedBytes: 65536, maxExpandedBytes: 65536, maxEntries: 2, maxManifestBytes: 32768 }
  for await (const part of encodePackage(inventory, async function* (fileId) {
    expect(fileId).toBe(inventory.sources.files[0]!.fileId)
    yield original
  }, limits, new AbortController().signal)) blocks.push(Buffer.from(part))
  const data = Buffer.concat(blocks)
  expect(data).toEqual(wire())
  expect(checkBackup(data, pin(data), evidence)).toMatchObject({
    status: 'copy-verified', sources: 2, sourceVersions: 3, records: 1, revisions: 1,
    verifiedFiles: 1, externalToCheck: 1, warnings: ['EXTERNAL_FILES_NEED_REVIEW'], reconciliation: 'evidence-matched',
  })
  expect(check(['--demo'])).toMatchObject({ synthetic: true, status: 'copy-verified' })
})

test('a zero-byte original and an original across the read boundary are each measured in full', () => {
  for (const original of [Buffer.alloc(0), Buffer.alloc(65537, 42)]) {
    const data = wire(sample(original))
    expect(checkBackup(data, pin(data))).toMatchObject({ status: 'copy-verified', reconciliation: 'not-supplied' })
    if (original.length) {
      original[65536] = 43
      const damage = frame(JSON.stringify(sample(Buffer.alloc(65537, 42)).inventory), original)
      expect(checkBackup(damage, pin(damage))).toMatchObject({ code: 'ORIGINAL_DIGEST_1' })
    }
  }
})

test('rejects handoff and future versions, missing bytes, noncanonical manifests and oversized declarations', () => {
  const data = wire()
  for (const format of ['eln-backup/2\n', 'eln-handoff/1']) {
    const altered = Buffer.from(data)
    altered.write(format)
    expect(checkBackup(altered, pin(altered))).toMatchObject({ code: 'UNSUPPORTED_FORMAT' })
  }
  for (const cut of [0, 32, 33]) {
    const truncated = data.subarray(0, data.length - cut - 1)
    expect(checkBackup(truncated, pin(data))).toMatchObject({ code: 'SIZE_MISMATCH' })
    expect(checkBackup(truncated, pin(truncated)).status).toBe('failed')
  }
  const duplicate = frame('{"workflows":[],' + JSON.stringify(sample().inventory).slice(1), Buffer.from('abc'))
  expect(checkBackup(duplicate, pin(duplicate))).toMatchObject({ code: 'MANIFEST' })
  const oversized = Buffer.from(data)
  oversized.writeUInt32BE(0xffffffff, 13)
  expect(checkBackup(oversized, pin(oversized))).toMatchObject({ code: 'MANIFEST_SIZE' })
  const extra = Buffer.concat([data, Buffer.of(1)])
  expect(checkBackup(extra, pin(extra))).toMatchObject({ code: 'TRAILING_BYTES' })
})

test('independent digest checks distinguish managed bytes, trailer and a valid but different issuance', () => {
  const data = wire()
  const changed = frame(JSON.stringify(sample().inventory), Buffer.from('abd'))
  expect(checkBackup(changed, pin(changed))).toMatchObject({ code: 'ORIGINAL_DIGEST_1' })
  const tail = Buffer.from(data)
  tail[tail.length - 1] = tail[tail.length - 1]! ^ 1
  expect(checkBackup(tail, pin(tail))).toMatchObject({ code: 'TRAILER_DIGEST' })
  const different = wire(sample(Buffer.from('abd')))
  expect(checkBackup(different, pin(data))).toMatchObject({ code: 'RECEIPT_DIGEST' })
})

test('reframing cannot mask broken original references, version gaps or a substituted head', () => {
  const verify = (change: (set: ReturnType<typeof sample>['inventory']) => void) => {
    const fixture = sample()
    change(fixture.inventory)
    const bytes = wire(fixture)
    return checkBackup(bytes, pin(bytes))
  }
  expect(verify(d => { d.sources.files.length = 0 })).toMatchObject({ code: 'FILE_PIN' })
  expect(verify(d => { d.sources.versions[0]!.detail.files[0]!.state = 'pending' })).toMatchObject({ code: 'FILE_SLOTS' })
  expect(verify(d => { d.sources.versions.shift() })).toMatchObject({ code: 'SOURCE_HISTORY' })
  expect(verify(d => { d.records.heads[0]!.body = '替换' })).toMatchObject({ code: 'RECORD_HEAD' })
  expect(verify(d => { d.records.revisions[0]!.snapshot.sourceRefs[0]!.version++ })).toMatchObject({ code: 'SOURCE_REFERENCE' })
  expect(verify(d => { Object.assign(d, { sessions: [] }) })).toMatchObject({ code: 'INVENTORY' })
})

test('A13 independently rejects unchecked external locations and cross-checks both lists against the copy', () => {
  const data = wire()
  const evidence = exampleRestoreEvidence()
  evidence.after.external[0]!.needsReview = false
  expect(checkBackup(data, pin(data), Buffer.from(JSON.stringify(evidence)))).toMatchObject({ code: 'RESTORE_EVIDENCE' })
  const different = wire(sample(Buffer.from('def')))
  expect(checkBackup(different, pin(different), sample().evidence)).toMatchObject({ code: 'EVIDENCE_MISMATCH' })
})

test('CLI reads only explicit synthetic files and emits no identifiers, paths, private content or errors', () => {
  const root = mkdtempSync(join(import.meta.dirname, 'temporary-'))
  const file = join(root, 'synthetic.elnbackup')
  const evidence = join(root, 'before-after.json')
  const bytes = wire()
  const args = [file, String(bytes.length), pin(bytes).sha256]
  try {
    expect(check(args)).toEqual({ status: 'failed', code: 'UNREADABLE_INPUT' })
    writeFileSync(file, bytes, { flag: 'wx' })
    writeFileSync(evidence, sample().evidence, { flag: 'wx' })
    const report = check([...args, evidence])
    expect(report).toMatchObject({ status: 'copy-verified', reconciliation: 'evidence-matched' })
    expect(JSON.stringify(report)).not.toMatch(/synthetic|fid|00000000|仅合成|sha256|elnbackup/)
    expect(readFileSync(file)).toEqual(bytes)
    expect(readFileSync(evidence)).toEqual(sample().evidence)
    expect(check([file])).toMatchObject({ status: 'failed', code: 'USAGE' })
  } finally {
    unlinkSync(file)
    unlinkSync(evidence)
    rmdirSync(root)
  }
})
