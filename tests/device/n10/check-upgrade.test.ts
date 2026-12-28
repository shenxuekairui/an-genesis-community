import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { exampleSnapshot } from '../../../contracts/device-snapshot.ts'
import { compareUpgradeSnapshots } from '../n13/checker.ts'
import { checkFiles, compareToArchives } from './check-upgrade.ts'

const signer = 'c'.repeat(64)
const sample = { ...exampleSnapshot, certificateSha256: signer, partitionAlias: 'synthetic-private-alias' }
const before = { ...sample, versionCode: 3 }
const after = { ...sample, versionCode: 4 }
const previous = { packageName: sample.packageName, versionCode: 3, versionName: '0.1-debug', signer, sha256: 'a'.repeat(64) }
const pair = { previous, candidate: { ...previous, versionCode: 4, versionName: '0.2-debug', sha256: 'b'.repeat(64) } }

test('a self-consistent snapshot pair can still be from the wrong builds or signer', () => {
  for (const [left, right, side] of [
    [{ ...before, versionCode: 2 }, after, 'before'], [before, { ...after, versionCode: 5 }, 'after'],
    [{ ...before, certificateSha256: 'd'.repeat(64) }, { ...after, certificateSha256: 'd'.repeat(64) }, 'before'],
  ] as const) {
    expect(compareUpgradeSnapshots(left, right).ok).toBe(true)
    expect(compareToArchives(pair, left, right)).toEqual({ exitCode: 1, reason: 'ARCHIVE_MISMATCH', side })
  }
})

test('empty, no original bytes or no pending evidence cannot satisfy the offline rehearsal', () => {
  const d = sample.drafts[0]!
  for (const drafts of [[], [{ ...d, slots: [] }], [{ ...d, pendingKeys: [] }]]) {
    const left = { ...before, drafts }, right = { ...after, drafts }
    expect(compareUpgradeSnapshots(left, right).ok).toBe(true)
    expect(compareToArchives(pair, left, right).reason).toBe('MISSING_SAMPLE')
  }
})

test('loss is reported without private aliases, a matching pair only reports counts', () => {
  const changed = { ...after, drafts: [] }
  const result = compareToArchives(pair, before, changed)
  expect(result.reason).toBe('OFFLINE_DIFFERENCE')
  expect(JSON.stringify(result)).not.toContain('draft-1')
  expect(compareToArchives(pair, before, after)).toEqual({ exitCode: 0, reason: 'METADATA_AND_SNAPSHOTS_CONSISTENT',
    versions: [3, 4], drafts: 1, slots: 1, pendingKeys: 1 })
  expect(compareToArchives(pair, {}, after).exitCode).toBe(2)
})

test('file inputs use the strict N13 parser and never infer missing observations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eln-upgrade-check-'))
  const a = join(dir, 'a.json'), b = join(dir, 'b.json')
  try {
    writeFileSync(a, JSON.stringify(before))
    expect(checkFiles(pair, a, b).exitCode).toBe(2)
    writeFileSync(b, '{"versionCode":4,' + JSON.stringify(after).slice(1))
    expect(checkFiles(pair, a, b).exitCode).toBe(2)
    writeFileSync(b, JSON.stringify(after))
    expect(checkFiles(pair, a, b).exitCode).toBe(0)
  } finally {
    for (const file of [a, b]) {
      try { unlinkSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    }
    rmdirSync(dir)
  }
})
