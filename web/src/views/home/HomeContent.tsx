import { useId, type ReactNode } from 'react'
import type { SaveState, Session } from '../../../../contracts/core.ts'
import {
  CaptureActions,
  FailedAlertIcon,
  PartialPendingIcon,
  SaveStatus,
  type CaptureActionId,
} from '../../ui/index.ts'
import styles from './home-content.module.css'

export type RecentItem = {
  id: string
  title: string
  meta: string
  actionLabel: string
}

export type PendingItem = {
  id: string
  title: string
  detail: string
  actionLabel: string
  severity: 'warning' | 'info'
}

export type HomeContentProps = {
  session?: Session | null | undefined
  saveState: SaveState
  saveDetail?: string | undefined
  recentItems: readonly RecentItem[]
  pendingItems: readonly PendingItem[]
  previewBanner?: string | undefined
  statusNote?: string | undefined
  onCaptureSelect: (action: CaptureActionId, trigger: HTMLButtonElement) => void
  onOpenRecent?: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  onOpenPending?: ((id: string, trigger: HTMLButtonElement) => void) | undefined
  onRetrySync?: (() => void) | undefined
  onInspectConflict?: (() => void) | undefined
  extraSlot?: ReactNode | undefined
}

export function HomeContent({
  session = null,
  saveState,
  saveDetail,
  recentItems,
  pendingItems,
  previewBanner,
  statusNote,
  onCaptureSelect,
  onOpenRecent,
  onOpenPending,
  onRetrySync,
  onInspectConflict,
  extraSlot,
}: HomeContentProps) {
  const recentHeadingId = useId()
  const pendingHeadingId = useId()

  return (
    <div className={styles.root} data-session-loaded={session ? 'true' : 'false'}>
      {previewBanner ? (
        <div className={styles.previewBanner} data-preview-banner="true" role="note">
          <p className={styles.bannerText}>{previewBanner}</p>
        </div>
      ) : null}

      <SaveStatus
        value={saveState}
        detail={saveDetail}
        onRetry={onRetrySync}
        onInspectConflict={onInspectConflict}
      />

      {statusNote ? (
        <p className={styles.statusNote} data-status-note="true">
          {statusNote}
        </p>
      ) : null}

      <CaptureActions onSelect={onCaptureSelect} heading="继续工作" />

      <div className={styles.columns}>
        <section className={styles.card} aria-labelledby={recentHeadingId}>
          <div className={styles.cardHeader}>
            <h2 id={recentHeadingId} className={styles.cardTitle}>
              最近打开
            </h2>
            {recentItems.length > 0 ? (
              <span className={styles.countBadge}>{recentItems.length}</span>
            ) : null}
          </div>

          {recentItems.length === 0 ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyTitle}>暂无最近打开记录</p>
              <p className={styles.emptyGuide}>
                尚未载入最近打开记录，不代表空间为空；可从上方入口新建记录或全局查找。
              </p>
              <button
                type="button"
                className={styles.emptyActionBtn}
                onClick={(event) => onCaptureSelect('manual', event.currentTarget)}
              >
                开始第一条记录
              </button>
            </div>
          ) : (
            <ul className={styles.itemList} role="list">
              {recentItems.map((item) => (
                <li key={item.id} className={styles.itemRow}>
                  <div className={styles.itemBody}>
                    <p className={styles.itemTitle}>{item.title}</p>
                    <p className={styles.itemMeta}>{item.meta}</p>
                  </div>
                  <button
                    type="button"
                    className={styles.itemActionBtn}
                    aria-label={`${item.actionLabel}：${item.title}`}
                    onClick={(event) => onOpenRecent?.(item.id, event.currentTarget)}
                  >
                    {item.actionLabel}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={styles.card} aria-labelledby={pendingHeadingId}>
          <div className={styles.cardHeader}>
            <h2 id={pendingHeadingId} className={styles.cardTitle}>
              需要判断
            </h2>
            {pendingItems.length > 0 ? (
              <span className={styles.countBadge}>{pendingItems.length}</span>
            ) : null}
          </div>

          {pendingItems.length === 0 ? (
            <div className={styles.emptyState}>
              {saveState.state === 'conflict' ? (
                <>
                  <p className={styles.emptyTitle}>存在待处理的版本冲突</p>
                  <p className={styles.emptyGuide}>
                    当前存在版本冲突（基线 v{saveState.baseVersion} 与服务器 v{saveState.currentVersion}），双方内容均已保留，请在上方状态栏查看差异。
                  </p>
                </>
              ) : saveState.state === 'failed' ? (
                <>
                  <p className={styles.emptyTitle}>存在待处理的保存或同步失败</p>
                  <p className={styles.emptyGuide}>
                    上方状态栏提示操作失败，请先核对原因与本机副本状态后重试。
                  </p>
                </>
              ) : saveState.state === 'partial' ? (
                <>
                  <p className={styles.emptyTitle}>仍有附件等待上传完成</p>
                  <p className={styles.emptyGuide}>
                    上方状态栏显示附件尚未全部确认同步，请留意原件上传进度。
                  </p>
                </>
              ) : (
                <>
                  <p className={styles.emptyTitle}>暂无已列出的待判断条目</p>
                  <p className={styles.emptyGuide}>
                    版本冲突、待整理原件或待补充检测结果加载后，将汇总在这里便于核对。
                  </p>
                </>
              )}
            </div>
          ) : (
            <ul className={styles.itemList} role="list">
              {pendingItems.map((item) => {
                const isWarning = item.severity === 'warning'
                return (
                  <li
                    key={item.id}
                    className={`${styles.itemRow} ${isWarning ? styles.pendingWarning : styles.pendingInfo}`}
                    data-severity={item.severity}
                  >
                    <div className={styles.itemBody}>
                      <div className={styles.itemTitleRow}>
                        <span className={styles.severityIcon}>
                          {isWarning ? (
                            <FailedAlertIcon size={18} />
                          ) : (
                            <PartialPendingIcon size={18} />
                          )}
                        </span>
                        <p className={styles.itemTitle}>{item.title}</p>
                      </div>
                      <p className={styles.itemDetail}>{item.detail}</p>
                    </div>
                    <button
                      type="button"
                      className={`${styles.itemActionBtn} ${isWarning ? styles.warningActionBtn : styles.infoActionBtn}`}
                      aria-label={`${item.actionLabel}：${item.title}`}
                      onClick={(event) => onOpenPending?.(item.id, event.currentTarget)}
                    >
                      {item.actionLabel}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>

      {extraSlot}
    </div>
  )
}
