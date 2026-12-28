import { assertUpgrade, inspectUpgrade, type ApkEvidence } from '../../../infra/mobile/apk-pair.ts'
import { compareUpgradeSnapshots, validateSnapshot } from '../n13/checker.ts'
import { isAc39Observations, validateAc39 } from '../../scenarios/a/ac39-evidence.ts'
import type { ValidationViolation } from '../../scenarios/a/types.ts'
import { readSnapshotFile } from '../n13/cli.ts'

type Pair = { previous: ApkEvidence, candidate: ApkEvidence }

// This is only a consistency check. Snapshot metadata cannot establish that
// an APK was installed or that a particular photo, receipt or edit was seen.
export function compareToArchives(pair: Pair, before: unknown, after: unknown, observations?: unknown) {
  assertUpgrade(pair.previous, pair.candidate)
  const left = validateSnapshot(before, 'before')
  const right = validateSnapshot(after, 'after')
  if (!left.ok || !right.ok) return { exitCode: 2, reason: 'INVALID_SNAPSHOT' }
  for (const [side, observed, apk] of [
    ['before', left.snapshot, pair.previous],
    ['after', right.snapshot, pair.candidate],
  ] as const) {
    if (observed.packageName !== apk.packageName || observed.versionCode !== apk.versionCode ||
        observed.certificateSha256 !== apk.signer.toLowerCase()) {
      return { exitCode: 1, reason: 'ARCHIVE_MISMATCH', side }
    }
  }
  const result = compareUpgradeSnapshots(left.snapshot, right.snapshot)
  if (result.status === 'invalid') return { exitCode: 2, reason: 'INVALID_SNAPSHOT' }
  if (!result.ok) {
    return { exitCode: 1, reason: 'OFFLINE_DIFFERENCE', codes: [...new Set(result.diffs.map(d => d.code))] }
  }
  const { beforeSlotCount, beforePendingKeyCount, beforeDraftCount } = result.summary
  if (!beforePendingKeyCount || !left.snapshot.drafts.some(d => d.slots.some(s => s.bytes > 0))) {
    return { exitCode: 1, reason: 'MISSING_SAMPLE' }
  }
  const summary = { versions: [pair.previous.versionCode, pair.candidate.versionCode],
    drafts: beforeDraftCount, slots: beforeSlotCount, pendingKeys: beforePendingKeyCount }
  if (observations === undefined) {
    return { exitCode: 0, reason: 'METADATA_AND_SNAPSHOTS_CONSISTENT', ...summary }
  }
  // Never take the snapshots or assume an installation method from this file.
  if (!isAc39Observations(observations)) return { exitCode: 2, reason: 'INVALID_OBSERVATIONS' }
  const violations: ValidationViolation[] = []
  validateAc39({ ac39UninstallReinstallForbidden: true },
    { ...observations, before: left.snapshot, after: right.snapshot }, violations)
  if (violations.length) {
    return { exitCode: 1, reason: 'OFFLINE_OBSERVATIONS_DIFFER',
      checks: [...new Set(violations.map(v => v.path))] }
  }
  return { exitCode: 0, reason: 'OFFLINE_OBSERVATIONS_CONSISTENT', ...summary }
}

export function checkFiles(pair: Pair, before: string, after: string, observationsPath?: string) {
  const left = readSnapshotFile(before, 'before')
  const right = readSnapshotFile(after, 'after')
  if (!left.ok || !right.ok) return { exitCode: 2, reason: 'INVALID_SNAPSHOT_FILE' }
  if (observationsPath === undefined) return compareToArchives(pair, left.value, right.value)
  // Reuse N13's bounded UTF-8 reader and duplicate-key checks. Only its
  // parsing result is used here, never its snapshot-specific file diagnostics.
  const log = readSnapshotFile(observationsPath, 'after')
  if (!log.ok) return { exitCode: 2, reason: 'INVALID_OBSERVATIONS_FILE' }
  return compareToArchives(pair, left.value, right.value, log.value)
}

if (import.meta.main) {
  try {
    const [oldHash, newHash, before, after, ...extra] = process.argv.slice(2)
    if (!oldHash || !newHash || !before || !after ||
        (extra.length && (extra.length !== 2 || extra[0] !== '--observations' || !extra[1]))) {
      throw new Error('INVALID_ARGUMENTS')
    }
    const result = checkFiles(inspectUpgrade(oldHash, newHash), before, after, extra[1])
    console.log(JSON.stringify(result))
    process.exitCode = result.exitCode
  } catch {
    console.error('无法核实归档或输入。请依次提供旧包摘要、新包摘要、升级前清单路径、升级后清单路径。核对现场记录可追加 --observations 和观察文件路径。')
    process.exitCode = 2
  }
}
