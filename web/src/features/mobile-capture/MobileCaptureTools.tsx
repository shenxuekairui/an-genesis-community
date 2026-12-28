import type { RefObject } from 'react'
import { JournalIcon } from '../../ui/JournalIcon.tsx'
import type { MobileCaptureNativeKind } from './types.ts'
import styles from './mobile-capture.module.css'

export function MobileCaptureTools({
  embedded, disabled, cameraUnavailable, pending, filesButton, forwardNativeCapture,
}: {
  embedded: boolean
  disabled: boolean
  cameraUnavailable: boolean
  pending: MobileCaptureNativeKind | undefined
  filesButton: RefObject<HTMLButtonElement | null>
  forwardNativeCapture: (kind: Exclude<MobileCaptureNativeKind, 'camera-retake'>) => void
}) {
  return (
    <div
      className={styles.quickToolbar}
      role="toolbar"
      aria-label="快捷采集动作"
      data-testid="mobile-capture-action-toolbar"
    >
      <button
        type="button"
        className={embedded ? styles.actionBtn : `${styles.actionBtn} ${styles.actionBtnPrimary}`}
        data-testid="mobile-capture-shoot-btn"
        disabled={disabled || cameraUnavailable}
        onClick={() => forwardNativeCapture('camera-append')}
      >
        {embedded && <JournalIcon name="camera" size={21} />}
        {pending === 'camera-append'
          ? '等待相机返回…'
          : embedded ? '拍照' : '拍照连拍'}
      </button>
      <button
        type="button"
        className={styles.actionBtn}
        data-testid="mobile-capture-album-btn"
        disabled={disabled}
        onClick={() => forwardNativeCapture('album-pick')}
      >
        {embedded && <JournalIcon name="photo" size={21} />}
        {pending === 'album-pick'
          ? '等待相册返回…'
          : embedded ? '相册' : '相册选图'}
      </button>
      <button
        type="button"
        className={styles.actionBtn}
        ref={filesButton}
        data-testid="mobile-capture-files-btn"
        disabled={disabled}
        onClick={() => forwardNativeCapture('file-import')}
      >
        {embedded && <JournalIcon name="attach" size={21} />}
        {pending === 'file-import'
          ? '等待文件返回…'
          : embedded ? '文件' : '导入文件'}
      </button>
    </div>
  )
}
