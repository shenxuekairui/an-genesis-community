import { batchFailure } from '../../platform/batch-failure.ts'
import type { BatchErrorPresentation } from './types.ts'

const BATCH_ERROR_TABLE: Readonly<Record<string, BatchErrorPresentation>> = {
  OFFLINE: {
    code: 'OFFLINE',
    message: '当前处于离线状态，原始表格草稿已完整保留，请恢复联网后再提交或撤销。',
    retryable: true,
  },
  NETWORK_INTERRUPTED: {
    code: 'NETWORK_INTERRUPTED',
    message: '网络连接中断，本次批量提交未确认落盘；原草稿已保留，可直接沿用同一操作标识重试。',
    retryable: true,
  },
  SESSION_EXPIRED: {
    code: 'SESSION_EXPIRED',
    message: '登录会话已失效，原草稿已保留；请重新登录后再继续批量提交或撤销。',
    retryable: false,
  },
  STALE_SESSION: {
    code: 'STALE_SESSION',
    message: '登录会话已更新，原草稿已保留；请刷新并重新确认后再提交。',
    retryable: false,
  },
  FORBIDDEN: {
    code: 'FORBIDDEN',
    message: '当前账号无权执行批量提交或撤销操作，原草稿未丢失。',
    retryable: false,
  },
  READ_ONLY: {
    code: 'READ_ONLY',
    message: '当前为只读模式，不允许提交或撤销批量记录。',
    retryable: false,
  },
  INVALID_INPUT: {
    code: 'INVALID_INPUT',
    message: '提交内容未通过校验，请核对标注异常的单元格后再试。',
    retryable: false,
  },
  ROW_INVALID: {
    code: 'ROW_INVALID',
    message: '存在未通过校验的行，已阻止提交无效行；请修正后再单独重试。',
    retryable: false,
  },
  EXECUTION_CONFIRM_REQUIRED: {
    code: 'EXECUTION_CONFIRM_REQUIRED',
    message: '当前处于计划转执行模式，请先逐行确认已执行后再提交。',
    retryable: false,
  },
  OPERATION_REUSED: {
    code: 'OPERATION_REUSED',
    message: '操作标识重复且请求内容不一致，已阻止重复写入；请调整后重新提交。',
    retryable: false,
  },
  VERSION_CONFLICT: {
    code: 'VERSION_CONFLICT',
    message: '目标记录版本已变更，无法直接覆盖或撤销；请刷新最新状态后再核对。',
    retryable: false,
  },
  UNDO_CONFLICT: {
    code: 'UNDO_CONFLICT',
    message: '该批次已有后续修订，无法直接整体撤销；请先查看版本历史。',
    retryable: false,
  },
  UNDO_EXPIRED: {
    code: 'UNDO_EXPIRED',
    message: '该批次已超出整体撤销窗口，当前记录未被更改。',
    retryable: false,
  },
  NOT_FOUND: {
    code: 'NOT_FOUND',
    message: '未找到对应的批次记录，原草稿已保留。',
    retryable: false,
  },
  RATE_LIMITED: {
    code: 'RATE_LIMITED',
    message: '操作过于频繁，请稍候片刻后再沿用原操作标识重试。',
    retryable: true,
  },
  TIMEOUT: {
    code: 'TIMEOUT',
    message: '请求超时，无法确认是否落盘，已保留原请求与操作标识，请原样重试核实。',
    retryable: true,
  },
  RECEIPT_PARSE_ERROR: {
    code: 'RECEIPT_PARSE_ERROR',
    message: '回执解析异常，无法确认是否落盘，已保留原请求与操作标识，请原样重试核实。',
    retryable: true,
  },
  TEMPORARY_FAILURE: {
    code: 'TEMPORARY_FAILURE',
    message: '服务暂不可用，原草稿已完整保留，请稍后重试。',
    retryable: true,
  },
  UNKNOWN_FAILURE: {
    code: 'UNKNOWN_FAILURE',
    message: '批量操作未能完成，原始表格草稿已完整保留，请稍后重试。',
    retryable: true,
  },
}

const UNKNOWN_BATCH_ERROR: BatchErrorPresentation = BATCH_ERROR_TABLE.UNKNOWN_FAILURE!

export type BatchCommitErrorOutcome = 'definite_not_persisted' | 'uncertain'

export type BatchCommitErrorClassification = {
  readonly presentation: BatchErrorPresentation
  readonly outcome: BatchCommitErrorOutcome
}

export function classifyBatchCommitError(error: unknown): BatchCommitErrorClassification {
  const failure = batchFailure(error)
  const code = failure.kind === 'timeout' ? 'TIMEOUT' : failure.kind === 'protocol' ? 'RECEIPT_PARSE_ERROR' : failure.code
  const known = Object.hasOwn(BATCH_ERROR_TABLE, code) ? BATCH_ERROR_TABLE[code] : undefined
  const presentation = known ?? UNKNOWN_BATCH_ERROR
  if (failure.written === false) return { presentation, outcome: 'definite_not_persisted' }
  return { presentation: presentation.retryable ? presentation : UNKNOWN_BATCH_ERROR, outcome: 'uncertain' }
}

export function mapBatchError(error: unknown): BatchErrorPresentation {
  const failure = batchFailure(error)
  return Object.hasOwn(BATCH_ERROR_TABLE, failure.code) ? BATCH_ERROR_TABLE[failure.code]! : UNKNOWN_BATCH_ERROR
}
