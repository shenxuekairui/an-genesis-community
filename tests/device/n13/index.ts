export {
  compareUpgradeSnapshots,
  formatDiffReport,
  parseSnapshotJson,
  validateSnapshot,
} from './checker.ts'
export type {
  UpgradeCheckReport,
  UpgradeComparisonSummary,
  UpgradeDiff,
  UpgradeDiffCode,
  ValidationIssue,
  ValidationIssueCode,
} from './checker.ts'
export { MAX_SNAPSHOT_FILE_BYTES, runCli } from './cli.ts'
export type { CliResult } from './cli.ts'
