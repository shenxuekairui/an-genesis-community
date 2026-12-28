import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compareUpgradeSnapshots,
  formatDiffReport,
  parseSnapshotJson,
  type UpgradeCheckReport,
  type ValidationIssue,
} from './checker.ts'

export const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024 // 10 MiB safety guard for metadata-only JSON

export type CliResult = {
  exitCode: 0 | 1 | 2
  stdout: string
  stderr: string
}

function invalidSingleIssue(issue: ValidationIssue): { ok: false, issues: readonly ValidationIssue[] } {
  return { ok: false, issues: [issue] }
}

function mapFileReadErrorMessage(error: unknown): string {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined
  switch (code) {
    case 'ENOENT':
      return '快照文件不存在。'
    case 'EACCES':
    case 'EPERM':
      return '无权限读取快照文件。'
    case 'EISDIR':
      return '快照路径是目录而非普通文件。'
    case 'ENOTDIR':
      return '快照路径中的父级段不是目录。'
    case 'ELOOP':
      return '快照路径存在过多符号链接重定向。'
    case 'ENAMETOOLONG':
      return '快照文件路径超出系统长度限制。'
    default:
      return '无法读取快照文件。'
  }
}

export function readSnapshotFile(
  filePath: string,
  side: 'before' | 'after',
): { ok: true, value: unknown } | { ok: false, issues: readonly ValidationIssue[] } {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const stats = fstatSync(fd)
    if (!stats.isFile()) {
      return invalidSingleIssue({
        side,
        code: 'FILE_READ_ERROR',
        path: '$',
        message: '快照路径必须是普通文件，不能是目录或特殊设备。',
      })
    }
    if (stats.size > MAX_SNAPSHOT_FILE_BYTES) {
      return invalidSingleIssue({
        side,
        code: 'FILE_TOO_LARGE',
        path: '$',
        message: `快照文件超过元数据安全上限（${MAX_SNAPSHOT_FILE_BYTES} 字节），拒绝读取。`,
      })
    }

    const chunks: Buffer[] = []
    let totalRead = 0
    const chunkSize = 65_536
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize)
      const bytesRead = readSync(fd, buf, 0, chunkSize, null)
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > MAX_SNAPSHOT_FILE_BYTES) {
        return invalidSingleIssue({
          side,
          code: 'FILE_TOO_LARGE',
          path: '$',
          message: `快照文件读取期间超过安全上限（${MAX_SNAPSHOT_FILE_BYTES} 字节），已中止。`,
        })
      }
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead))
    }

    const combined = Buffer.concat(chunks, totalRead)
    let rawText: string
    try {
      rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(combined)
    } catch {
      return invalidSingleIssue({
        side,
        code: 'INVALID_UTF8',
        path: '$',
        message: '快照文件包含非法 UTF-8 字节序列，已拒绝。',
      })
    }

    return parseSnapshotJson(rawText, side)
  } catch (error) {
    return invalidSingleIssue({
      side,
      code: 'FILE_READ_ERROR',
      path: '$',
      message: mapFileReadErrorMessage(error),
    })
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors after read completion
      }
    }
  }
}

export function runCli(argv: readonly string[]): CliResult {
  let jsonOutput = false
  let endOfOptions = false
  const positional: string[] = []

  for (const arg of argv) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && arg === '--json') {
      jsonOutput = true
      continue
    }
    if (!endOfOptions && arg.startsWith('-')) {
      return {
        exitCode: 2,
        stdout: '',
        stderr:
          '包含未知或不允许的命令行选项。\n用法：node tests/device/n13/cli.ts [--json] [--] <before.json> <after.json>\n',
      }
    }
    positional.push(arg)
  }

  const beforePath = positional[0]
  const afterPath = positional[1]
  if (positional.length !== 2 || !beforePath || !afterPath) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: '用法：node tests/device/n13/cli.ts [--json] [--] <before.json> <after.json>\n',
    }
  }

  const beforeLoaded = readSnapshotFile(beforePath, 'before')
  const afterLoaded = readSnapshotFile(afterPath, 'after')

  let report: UpgradeCheckReport
  if (!beforeLoaded.ok || !afterLoaded.ok) {
    report = {
      status: 'invalid',
      ok: false,
      exitCode: 2,
      validationIssues: [
        ...(beforeLoaded.ok ? [] : beforeLoaded.issues),
        ...(afterLoaded.ok ? [] : afterLoaded.issues),
      ],
      diffs: [],
    }
  } else {
    report = compareUpgradeSnapshots(beforeLoaded.value, afterLoaded.value)
  }

  if (jsonOutput) {
    return {
      exitCode: report.exitCode,
      stdout: `${JSON.stringify(report, null, 2)}\n`,
      stderr: '',
    }
  }

  const formatted = `${formatDiffReport(report)}\n`
  return {
    exitCode: report.exitCode,
    stdout: report.ok ? formatted : '',
    stderr: report.ok ? '' : formatted,
  }
}

function isDirectCliInvocation(): boolean {
  const argPath = process.argv[1]
  if (!argPath) return false
  try {
    const a = realpathSync.native(resolve(argPath))
    const b = realpathSync.native(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch {
    const a = resolve(argPath)
    const b = resolve(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  }
}

if (isDirectCliInvocation()) {
  const result = runCli(process.argv.slice(2))
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exitCode = result.exitCode
}
