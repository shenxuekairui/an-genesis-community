import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { buildGoldenDeviceObservation } from '../../scenarios/a/expectations.ts'
import { checkFiles } from './check-upgrade.ts'

const { before, after, ...observations } = buildGoldenDeviceObservation().ac39
const previous = {
  packageName: before.packageName, versionCode: before.versionCode, versionName: '0.1-debug',
  signer: before.certificateSha256, sha256: 'a'.repeat(64),
}
const pair = { previous, candidate: {
  ...previous, versionCode: after.versionCode, versionName: '0.2-debug', sha256: 'b'.repeat(64),
} }

function withFiles(run: (left: string, right: string, report: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'eln-observation-'))
  const left = join(dir, 'before.json'), right = join(dir, 'after.json'), report = join(dir, 'observations.json')
  try {
    writeFileSync(left, JSON.stringify(before))
    writeFileSync(right, JSON.stringify(after))
    run(left, right, report)
  } finally {
    for (const file of [left, right, report]) {
      try { unlinkSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    rmdirSync(dir)
  }
}

test('the observation path distinguishes matching manifests from independent upgrade checks', () => {
  withFiles((a, b, file) => {
    writeFileSync(file, JSON.stringify(observations))
    expect(checkFiles(pair, a, b).reason).toBe('METADATA_AND_SNAPSHOTS_CONSISTENT')
    const result = checkFiles(pair, a, b, file)
    expect(result).toMatchObject({ exitCode: 0, reason: 'OFFLINE_OBSERVATIONS_CONSISTENT' })
    expect(JSON.stringify(result)).not.toContain(before.partitionAlias)
    expect(checkFiles({ ...pair, candidate: { ...pair.candidate, versionCode: 5 } }, a, b, file).reason)
      .toBe('ARCHIVE_MISMATCH')
  })
})

test('identical snapshots cannot hide a changed conflict, lost receipt or reinstall', () => {
  withFiles((a, b, file) => {
    const changed = structuredClone(observations)
    changed.afterEvidence.conflict.editSha256 = 'b'.repeat(64)
    const lost = structuredClone(observations)
    lost.beforeEvidence.receipts.pop()
    for (const row of [changed, lost, { ...observations, usedUninstallReinstall: true }]) {
      writeFileSync(file, JSON.stringify(row))
      const result = checkFiles(pair, a, b, file)
      expect(result).toMatchObject({ exitCode: 1, reason: 'OFFLINE_OBSERVATIONS_DIFFER' })
      expect(JSON.stringify(result)).not.toContain(changed.afterEvidence.conflict.draftId)
      expect(JSON.stringify(result)).not.toContain(changed.afterEvidence.conflict.editSha256)
    }
  })
})

test('missing or invalid independent input never falls back to a snapshot-only result', () => {
  withFiles((a, b, file) => {
    expect(checkFiles(pair, a, b, file).exitCode).toBe(2)
    for (const data of [
      '{}', 'null', JSON.stringify({ ...observations, before }),
      JSON.stringify({ ...observations, secret: 'synthetic-private' }),
      JSON.stringify({ beforeEvidence: observations.beforeEvidence, afterEvidence: observations.afterEvidence }),
      '{"usedUninstallReinstall":true,' + JSON.stringify(observations).slice(1),
    ]) {
      writeFileSync(file, data)
      const result = checkFiles(pair, a, b, file)
      expect(result.exitCode).toBe(2)
      expect(JSON.stringify(result)).not.toContain('synthetic-private')
    }
  })
})
