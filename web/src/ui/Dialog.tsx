import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react'
import { CloseIcon } from './Icons.tsx'
import styles from './dialog.module.css'

export type DialogCloseReason = 'cancel' | 'dismiss' | 'action'

export type DialogProps = {
  open: boolean
  title: string
  description?: string | undefined
  onClose: (reason: DialogCloseReason) => void
  dismissible?: boolean | undefined
  children: ReactNode
  footer?: ReactNode | undefined
  initialFocusRef?: RefObject<HTMLElement | null> | undefined
  returnFocusTo?: HTMLElement | null | undefined
  getFallbackFocusTarget?: (() => HTMLElement | null) | undefined
}

function isFocusableVisible(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let cur: HTMLElement | null = el
    while (cur) {
      if (cur.hasAttribute('hidden')) return false
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      cur = cur.parentElement
    }
  }
  return true
}

function isOutsideDialog(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

export function Dialog({
  open,
  title,
  description,
  onClose,
  dismissible = true,
  children,
  footer,
  initialFocusRef,
  returnFocusTo,
  getFallbackFocusTarget,
}: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const invokerRef = useRef<HTMLElement | null>(null)
  const closeReasonRef = useRef<DialogCloseReason>('dismiss')
  const wasOpenRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const fallbackFocusRef = useRef(getFallbackFocusTarget)
  fallbackFocusRef.current = getFallbackFocusTarget

  const titleId = useId()
  const descId = useId()

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    const supportsNativeModal = typeof dialog.showModal === 'function'

    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true
      closeReasonRef.current = 'dismiss'
      invokerRef.current =
        returnFocusTo ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null)

      if (supportsNativeModal) {
        if (!dialog.open) dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }

      const focusTarget = initialFocusRef?.current ?? closeBtnRef.current
      if (focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus()
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false
      if (supportsNativeModal) {
        if (dialog.open) {
          dialog.close()
          dialog.returnValue = ''
        }
      } else {
        dialog.removeAttribute('open')
      }

      const restoreTarget = returnFocusTo ?? invokerRef.current
      invokerRef.current = null

      const applyFocusRestore = () => {
        if (wasOpenRef.current) return
        if (isFocusableVisible(restoreTarget)) {
          restoreTarget.focus()
          if (document.activeElement === restoreTarget) return
        }
        const fallback = fallbackFocusRef.current?.()
        if (isFocusableVisible(fallback)) {
          fallback.focus()
        }
      }

      applyFocusRestore()
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        const frame = window.requestAnimationFrame(() => {
          const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
          if (!active || active === document.body || !isFocusableVisible(active)) {
            applyFocusRestore()
          }
        })
        return () => window.cancelAnimationFrame(frame)
      }
    }
  }, [open, initialFocusRef, returnFocusTo])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || !open) return

    const handleCancel = (event: Event) => {
      event.preventDefault()
      closeReasonRef.current = 'cancel'
      onCloseRef.current('cancel')
    }

    const handleClose = () => {
      // close() queues a notification. A fast Escape → Enter can reopen this
      // same element before the event for the old opening is delivered.
      if (dialog.open) return
      const reason = closeReasonRef.current
      dialog.returnValue = ''
      if (wasOpenRef.current) {
        onCloseRef.current(reason)
      }
    }

    dialog.addEventListener('cancel', handleCancel)
    dialog.addEventListener('close', handleClose)

    // Keyboard Escape fallback for jsdom or non-modal environments
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && typeof dialog.showModal !== 'function') {
        event.preventDefault()
        closeReasonRef.current = 'cancel'
        onCloseRef.current('cancel')
      }
    }
    document.addEventListener('keydown', handleKeyDown)

    // Pointer light-dismiss fallback when native closedBy is unavailable
    let pressedOutside = false
    const needsPointerFallback =
      dismissible &&
      typeof HTMLDialogElement !== 'undefined' &&
      !('closedBy' in HTMLDialogElement.prototype)

    const handlePointerDown = (event: PointerEvent) => {
      pressedOutside = event.target === dialog && isOutsideDialog(event, dialog)
    }
    const handlePointerUp = (event: PointerEvent) => {
      if (pressedOutside && event.target === dialog && isOutsideDialog(event, dialog)) {
        closeReasonRef.current = 'dismiss'
        onCloseRef.current('dismiss')
      }
      pressedOutside = false
    }

    if (needsPointerFallback) {
      dialog.addEventListener('pointerdown', handlePointerDown)
      dialog.addEventListener('pointerup', handlePointerUp)
    }

    return () => {
      dialog.removeEventListener('cancel', handleCancel)
      dialog.removeEventListener('close', handleClose)
      document.removeEventListener('keydown', handleKeyDown)
      if (needsPointerFallback) {
        dialog.removeEventListener('pointerdown', handlePointerDown)
        dialog.removeEventListener('pointerup', handlePointerUp)
      }
    }
  }, [open, dismissible])

  // Note: Do not set role="dialog" or aria-modal on native <dialog> when showModal is supported.
  const closedByProp = { closedby: dismissible ? 'any' : 'closerequest' } as Record<string, string>

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      {...closedByProp}
    >
      <div className={styles.header}>
        <div className={styles.headingGroup}>
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
          {description && (
            <p id={descId} className={styles.description}>
              {description}
            </p>
          )}
        </div>
        <button
          ref={closeBtnRef}
          type="button"
          className={styles.closeBtn}
          aria-label="关闭对话框"
          onClick={() => {
            closeReasonRef.current = 'cancel'
            onClose('cancel')
          }}
        >
          <CloseIcon size={20} />
        </button>
      </div>
      <div className={styles.body}>{children}</div>
      {footer && <div className={styles.footer}>{footer}</div>}
    </dialog>
  )
}
