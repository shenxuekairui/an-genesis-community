import { useEffect, useRef } from 'react'
import { Dialog, type DialogCloseReason } from '../../ui/index.ts'
import type { DiscardPromptState } from './types.ts'
import styles from './mobile-navigation.module.css'

export type DiscardConfirmDialogProps = {
  prompt: DiscardPromptState | null
  busy?: boolean | undefined
  returnFocusTo?: HTMLElement | null | undefined
  getFallbackFocusTarget?: (() => HTMLElement | null) | undefined
  onKeepEditing: () => void
  onConfirmDiscard: () => void
}

export function DiscardConfirmDialog({
  prompt,
  busy = false,
  returnFocusTo,
  getFallbackFocusTarget,
  onKeepEditing,
  onConfirmDiscard,
}: DiscardConfirmDialogProps) {
  const keepEditingRef = useRef<HTMLButtonElement>(null)
  const promptRouteId = prompt?.routeId ?? null

  // When a multi-dirty cascade advances the open dialog to a parent route,
  // reset focus back to the safe "继续编辑" button so an accidental double-tap
  // or Enter cannot immediately discard the parent draft.
  useEffect(() => {
    if (promptRouteId !== null) {
      keepEditingRef.current?.focus()
    }
  }, [promptRouteId])

  const handleClose = (_reason: DialogCloseReason) => {
    if (busy || prompt === null) {
      return
    }
    onKeepEditing()
  }

  const handleKeepEditing = () => {
    if (busy || prompt === null) {
      return
    }
    onKeepEditing()
  }

  const handleConfirmDiscard = () => {
    if (busy || prompt === null) {
      return
    }
    onConfirmDiscard()
  }

  const description = prompt
    ? `「${prompt.routeLabel}」有尚未写入本机草稿的内容，直接离开将放弃当前未保存编辑。`
    : undefined

  return (
    <Dialog
      open={prompt !== null}
      title="离开前确认未保存内容"
      description={description}
      dismissible={!busy}
      initialFocusRef={keepEditingRef}
      returnFocusTo={returnFocusTo}
      getFallbackFocusTarget={getFallbackFocusTarget}
      onClose={handleClose}
      footer={
        <div className={styles.dialogFooter}>
          <button
            ref={keepEditingRef}
            type="button"
            className={styles.secondaryBtn}
            disabled={busy}
            onClick={handleKeepEditing}
          >
            继续编辑
          </button>
          <button
            type="button"
            className={styles.dangerBtn}
            disabled={busy}
            onClick={handleConfirmDiscard}
          >
            放弃并离开
          </button>
        </div>
      }
    >
      <div className={styles.dialogBody}>
        {prompt?.reason === 'navigate' && prompt.targetRoute ? (
          <p className={styles.dialogTargetNote}>
            即将切换至「{prompt.targetRoute.label}」
          </p>
        ) : null}
        <p className={styles.dialogHint}>
          选择「继续编辑」将留在当前页面并保留已输入内容。
        </p>
        {busy ? (
          <p className={styles.dialogBusyNote} role="status" aria-live="polite">
            正在处理当前离开请求，请稍候…
          </p>
        ) : null}
      </div>
    </Dialog>
  )
}
