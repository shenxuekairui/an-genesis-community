import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createInvalidReport,
  formatReconciliationReport,
  reconcileEvidenceBytes,
} from './reconciler.ts'
import type { CliResult, ReconciliationReport, ValidationIssue } from './types.ts'

export const MAX_EVIDENCE_FILE_BYTES = 10 * 1024 * 1024 // 10 MiB safety guard for synthetic metadata JSON

const CLI_USAGE_LINE = '用法：node tests/inspect/restore/cli.ts [--json] [--stdin | [--] <evidence.json>]'

export type RunCliOptions = {
  stdinBytes?: Uint8Array
}

function invalidSingleIssue(
  issue: ValidationIssue,
): { ok: false, issues: readonly ValidationIssue[] } {
  return { ok: false, issues: [issue] }
}

function getErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function mapFileReadErrorMessage(error: unknown): string {
  const code = getErrorCode(error)
  switch (code) {
    case 'ENOENT':
      return '对账证据文件不存在。'
    case 'EACCES':
    case 'EPERM':
      return '无权限读取对账证据文件。'
    case 'EISDIR':
      return '对账路径是目录而非普通文件。'
    case 'ENOTDIR':
      return '对账路径中的父级段不是目录。'
    case 'ELOOP':
      return '对账路径存在过多符号链接重定向。'
    case 'ENAMETOOLONG':
      return '对账文件路径超出系统长度限制。'
    default:
      return '无法读取对账证据文件。'
  }
}

function readEvidenceFileBytes(
  filePath: string,
): { ok: true, bytes: Uint8Array } | { ok: false, issues: readonly ValidationIssue[] } {
  let fd: number | undefined
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const stats = fstatSync(fd)
    if (!stats.isFile()) {
      return invalidSingleIssue({
        code: 'FILE_READ_ERROR',
        path: '$',
        message: '对账路径必须是普通文件，不能是目录或特殊设备。',
      })
    }
    if (stats.size > MAX_EVIDENCE_FILE_BYTES) {
      return invalidSingleIssue({
        code: 'FILE_TOO_LARGE',
        path: '$',
        message: `对账证据文件超过元数据安全上限（${MAX_EVIDENCE_FILE_BYTES} 字节），拒绝读取。`,
      })
    }

    const chunks: Buffer[] = []
    let totalRead = 0
    const chunkSize = 65_536
    let current = Buffer.allocUnsafe(chunkSize)
    let fillOffset = 0
    while (true) {
      let bytesRead = 0
      try {
        bytesRead = readSync(fd, current, fillOffset, chunkSize - fillOffset, null)
      } catch (error) {
        if (getErrorCode(error) === 'EINTR') continue
        throw error
      }
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > MAX_EVIDENCE_FILE_BYTES) {
        return invalidSingleIssue({
          code: 'FILE_TOO_LARGE',
          path: '$',
          message: `对账证据文件读取期间超过安全上限（${MAX_EVIDENCE_FILE_BYTES} 字节），已中止。`,
        })
      }
      fillOffset += bytesRead
      if (fillOffset === chunkSize) {
        chunks.push(current)
        current = Buffer.allocUnsafe(chunkSize)
        fillOffset = 0
      }
    }
    if (fillOffset > 0) {
      chunks.push(current.subarray(0, fillOffset))
    }

    return {
      ok: true,
      bytes: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead),
    }
  } catch (error) {
    return invalidSingleIssue({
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

function readEvidenceStdinBytes(): { ok: true, bytes: Uint8Array } | { ok: false, issues: readonly ValidationIssue[] } {
  const chunks: Buffer[] = []
  let totalRead = 0
  const chunkSize = 65_536
  let current = Buffer.allocUnsafe(chunkSize)
  let fillOffset = 0
  let eagainRetries = 0
  const maxEagainRetries = 200
  const sleepView = new Int32Array(new SharedArrayBuffer(4))

  try {
    while (true) {
      let bytesRead = 0
      try {
        bytesRead = readSync(0, current, fillOffset, chunkSize - fillOffset, null)
        eagainRetries = 0
      } catch (error) {
        const code = getErrorCode(error)
        if (code === 'EOF') break
        if (code === 'EINTR') continue
        if (code === 'EAGAIN' && eagainRetries < maxEagainRetries) {
          eagainRetries += 1
          Atomics.wait(sleepView, 0, 0, 5)
          continue
        }
        return invalidSingleIssue({
          code: 'FILE_READ_ERROR',
          path: '$',
          message: '无法从标准输入读取对账证据。',
        })
      }
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > MAX_EVIDENCE_FILE_BYTES) {
        return invalidSingleIssue({
          code: 'FILE_TOO_LARGE',
          path: '$',
          message: `标准输入超过元数据安全上限（${MAX_EVIDENCE_FILE_BYTES} 字节），已中止。`,
        })
      }
      fillOffset += bytesRead
      if (fillOffset === chunkSize) {
        chunks.push(current)
        current = Buffer.allocUnsafe(chunkSize)
        fillOffset = 0
      }
    }
    if (fillOffset > 0) {
      chunks.push(current.subarray(0, fillOffset))
    }
    return {
      ok: true,
      bytes: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead),
    }
  } catch {
    return invalidSingleIssue({
      code: 'FILE_READ_ERROR',
      path: '$',
      message: '无法从标准输入读取对账证据。',
    })
  }
}

function emitReport(report: ReconciliationReport, jsonOutput: boolean): CliResult {
  if (jsonOutput) {
    return {
      exitCode: report.exitCode,
      stdout: `${JSON.stringify(report, null, 2)}\n`,
      stderr: '',
    }
  }
  const formatted = `${formatReconciliationReport(report)}\n`
  return {
    exitCode: report.exitCode,
    stdout: report.ok ? formatted : '',
    stderr: report.ok ? '' : formatted,
  }
}

export function runCli(argv: readonly string[], options?: RunCliOptions): CliResult {
  let jsonOutput = false
  let useStdin = false
  let endOfOptions = false
  let hasUnknownOption = false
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
    if (!endOfOptions && arg === '--stdin') {
      useStdin = true
      continue
    }
    if (!endOfOptions && arg.startsWith('-')) {
      hasUnknownOption = true
      continue
    }
    positional.push(arg)
  }

  if (hasUnknownOption) {
    const report = createInvalidReport([
      {
        code: 'CLI_USAGE_ERROR',
        path: '$',
        message: `包含未知或不允许的命令行选项。${CLI_USAGE_LINE}`,
      },
    ])
    return emitReport(report, jsonOutput)
  }

  if (useStdin && positional.length > 0) {
    const report = createInvalidReport([
      {
        code: 'CLI_USAGE_ERROR',
        path: '$',
        message: `不能同时指定 --stdin 与文件路径。${CLI_USAGE_LINE}`,
      },
    ])
    return emitReport(report, jsonOutput)
  }

  if (!useStdin && (positional.length !== 1 || !positional[0])) {
    const report = createInvalidReport([
      {
        code: 'CLI_USAGE_ERROR',
        path: '$',
        message: `请提供单个对账证据文件路径或使用 --stdin。${CLI_USAGE_LINE}`,
      },
    ])
    return emitReport(report, jsonOutput)
  }

  let loaded: { ok: true, bytes: Uint8Array } | { ok: false, issues: readonly ValidationIssue[] }
  if (useStdin) {
    if (options?.stdinBytes !== undefined) {
      if (options.stdinBytes.byteLength > MAX_EVIDENCE_FILE_BYTES) {
        loaded = invalidSingleIssue({
          code: 'FILE_TOO_LARGE',
          path: '$',
          message: `标准输入超过元数据安全上限（${MAX_EVIDENCE_FILE_BYTES} 字节），已中止。`,
        })
      } else {
        loaded = { ok: true, bytes: options.stdinBytes }
      }
    } else {
      loaded = readEvidenceStdinBytes()
    }
  } else {
    loaded = readEvidenceFileBytes(positional[0]!)
  }

  const report: ReconciliationReport = loaded.ok
    ? reconcileEvidenceBytes(loaded.bytes)
    : createInvalidReport(loaded.issues)

  return emitReport(report, jsonOutput)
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
