import type { SaveState } from '../../../contracts/core.ts'
import {
  ConflictDiffIcon,
  FailedAlertIcon,
  LocalDeviceIcon,
  PartialPendingIcon,
  SyncedCheckIcon,
  SyncingIcon,
  UnsavedIcon,
} from './Icons.tsx'
import styles from './save-status.module.css'

export type SaveStatusProps = {
  value: SaveState
  detail?: string | undefined
  compact?: boolean | undefined
  onRetry?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
}

type StatusPresentation = {
  label: string
  defaultDetail: string
  tone: 'neutral' | 'amber' | 'info' | 'success' | 'danger'
  assertive: boolean
  icon: React.ReactNode
}

const ERROR_MESSAGES: Record<string, string> = {
  SESSION_EXPIRED: '会话已失效，请重新登录原账号后继续',
  FORBIDDEN: '当前账号无权操作此内容',
  NOT_FOUND: '目标记录或原件未找到',
  NETWORK_INTERRUPTED: '网络连接中断，恢复后可继续',
  LOCAL_QUOTA: '本机存储空间不足',
  LOCAL_WRITE_FAILED: '本机写入失败',
  QUOTA_EXCEEDED: '服务器空间不足，可改为仅登记位置或释放容量',
  FILE_TOO_LARGE: '文件超过上传上限，可改为仅登记位置',
  RATE_LIMITED: '请求过于频繁，请稍后重试',
  TEMPORARY_FAILURE: '服务暂不可用，请稍后重试',
}

function describeLocalCopy(localCopy: boolean): string {
  return localCopy
    ? '本机副本已保留，可稍后重试。'
    : '尚未写入本机存储，请保留当前输入或另存。'
}

function describeFailure(code: string, localCopy: boolean): string {
  const reason = ERROR_MESSAGES[code] ?? `错误代码 ${code}`
  return `${reason}。${describeLocalCopy(localCopy)}`
}

export function presentSaveState(value: SaveState): StatusPresentation {
  switch (value.state) {
    case 'unsaved':
      return {
        label: '未保存',
        defaultDetail: '尚未写入本机存储，离开前请保存或保留内容。',
        tone: 'neutral',
        assertive: false,
        icon: <UnsavedIcon size={16} />,
      }
    case 'local':
      return {
        label: '仅本机',
        defaultDetail: '已写入本机草稿，联网后将继续同步至服务器。',
        tone: 'amber',
        assertive: false,
        icon: <LocalDeviceIcon size={16} />,
      }
    case 'syncing':
      return {
        label: '同步中',
        defaultDetail: '正在与服务器核验原件与记录。',
        tone: 'info',
        assertive: false,
        icon: <SyncingIcon size={16} />,
      }
    case 'partial': {
      if (!Number.isSafeInteger(value.pendingCount) || value.pendingCount < 1) {
        return {
          label: '附件待传数量异常',
          defaultDetail: '收到无效的待传附件计数，尚未确认同步完成，请刷新或重新核对原件状态。',
          tone: 'danger',
          assertive: true,
          icon: <FailedAlertIcon size={16} />,
        }
      }
      return {
        label: `附件待传 ${value.pendingCount} 项`,
        defaultDetail: `正文已收件，仍有 ${value.pendingCount} 项附件等待上传并核验，尚未完成全部同步。`,
        tone: 'amber',
        assertive: false,
        icon: <PartialPendingIcon size={16} />,
      }
    }
    case 'synced':
      return {
        label: '已同步',
        defaultDetail: '服务器已确认全部原件与记录，可在电脑端继续整理。',
        tone: 'success',
        assertive: false,
        icon: <SyncedCheckIcon size={16} />,
      }
    case 'failed':
      return {
        label: '失败',
        defaultDetail: describeFailure(value.code, value.localCopy),
        tone: 'danger',
        assertive: true,
        icon: <FailedAlertIcon size={16} />,
      }
    case 'conflict':
      return {
        label: '版本冲突',
        defaultDetail: `本机基线 v${value.baseVersion} 与服务器当前 v${value.currentVersion} 存在差异，双方版本均已保留。`,
        tone: 'amber',
        assertive: true,
        icon: <ConflictDiffIcon size={16} />,
      }
  }
}

function buildStatusDetail(value: SaveState, presentation: StatusPresentation, detail?: string): string {
  if (!detail) return presentation.defaultDetail
  if (value.state === 'failed') {
    return `${detail}。${describeLocalCopy(value.localCopy)}`
  }
  if (value.state === 'conflict') {
    return `${detail}（本机基线 v${value.baseVersion}，当前 v${value.currentVersion}，双方均已保留）`
  }
  return detail
}

export function SaveStatus({
  value,
  detail,
  compact = false,
  onRetry,
  onInspectConflict,
}: SaveStatusProps) {
  const presentation = presentSaveState(value)
  const message = buildStatusDetail(value, presentation, detail)
  const displayLabel =
    compact && value.state === 'failed'
      ? `${presentation.label}（${value.localCopy ? '保留本机' : '未存本机'}）`
      : presentation.label

  return (
    <div
      className={`${styles.container} ${styles[presentation.tone]} ${compact ? styles.compact : ''}`}
      role={presentation.assertive ? 'alert' : 'status'}
      aria-live={presentation.assertive ? 'assertive' : 'polite'}
      aria-atomic="true"
      data-save-state={value.state}
    >
      <div className={styles.main}>
        <span className={styles.badge}>
          {presentation.icon}
          <span>{displayLabel}</span>
        </span>
        {!compact && <span className={styles.detail}>{message}</span>}
      </div>

      {(value.state === 'failed' && onRetry) || (value.state === 'conflict' && onInspectConflict) ? (
        <div className={styles.actions}>
          {value.state === 'failed' && onRetry && (
            <button type="button" className={styles.actionBtn} onClick={onRetry}>
              重试
            </button>
          )}
          {value.state === 'conflict' && onInspectConflict && (
            <button type="button" className={styles.actionBtn} onClick={onInspectConflict}>
              查看差异
            </button>
          )}
        </div>
      ) : null}
    </div>
  )
}
