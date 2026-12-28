import type { CaptureIntentKind, PendingCaptureIntent } from './types.ts'
import styles from './mobile-navigation.module.css'

export type CaptureRecoveryBannerProps = {
  intent: PendingCaptureIntent | null
  recoveredFromLifecycle: boolean
  disabled?: boolean | undefined
  onResumeWaiting?: (() => void) | undefined
  onCancelIntent?: ((intentId: string) => void) | undefined
}

const CAPTURE_INTENT_KIND_LABELS: Record<CaptureIntentKind, string> = {
  'camera-append': '连续拍摄',
  'camera-retake': '重拍单页',
  'album-pick': '相册多选',
  'file-import': '文件导入',
}

export function formatCaptureIntentKind(kind: CaptureIntentKind): string {
  return CAPTURE_INTENT_KIND_LABELS[kind]
}

export function CaptureRecoveryBanner({
  intent,
  recoveredFromLifecycle,
  disabled = false,
  onResumeWaiting,
  onCancelIntent,
}: CaptureRecoveryBannerProps) {
  if (intent === null) {
    return null
  }

  const kindLabel = formatCaptureIntentKind(intent.kind)
  const heading = recoveredFromLifecycle ? '采集恢复等待中' : '等待原生采集返回'
  const statusCopy = recoveredFromLifecycle
    ? `已从后台恢复未完成的「${kindLabel}」采集任务，正在等待原生采集回执，不会重复创建记录。`
    : `正在等待「${kindLabel}」原生采集返回，返回前已保留当前草稿与上下文。`

  const handleResumeWaiting = () => {
    if (disabled || !onResumeWaiting) {
      return
    }
    onResumeWaiting()
  }

  const handleCancelIntent = () => {
    if (disabled || !onCancelIntent) {
      return
    }
    onCancelIntent(intent.intentId)
  }

  const bannerToneClass = recoveredFromLifecycle
    ? styles.recoveryBannerRecovered
    : styles.recoveryBannerWaiting

  return (
    <div
      className={`${styles.recoveryBanner} ${bannerToneClass}`}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-capture-kind={intent.kind}
      data-recovered-from-lifecycle={recoveredFromLifecycle ? 'true' : 'false'}
    >
      <div className={styles.recoveryBody}>
        <div className={styles.recoveryHeader}>
          <span className={styles.recoveryBadge}>{heading}</span>
          <span className={styles.recoveryKind}>{kindLabel}</span>
        </div>
        <p className={styles.recoveryText}>{statusCopy}</p>
      </div>

      {onResumeWaiting || onCancelIntent ? (
        <div className={styles.recoveryActions}>
          {onResumeWaiting ? (
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={disabled}
              onClick={handleResumeWaiting}
            >
              继续等待
            </button>
          ) : null}
          {onCancelIntent ? (
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={disabled}
              onClick={handleCancelIntent}
            >
              取消本次采集等待
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
