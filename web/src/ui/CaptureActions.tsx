import { useId } from 'react'
import { CameraIcon, EditIcon, FolderImportIcon, PasteIcon } from './Icons.tsx'
import styles from './capture-actions.module.css'

export type CaptureActionId = 'camera' | 'paste' | 'manual' | 'file'

export type CaptureActionMeta = {
  id: CaptureActionId
  label: string
  hint: string
}

export const CAPTURE_ACTION_LIST: readonly CaptureActionMeta[] = [
  { id: 'camera', label: '拍照或选图', hint: '整页、仪器屏幕、样品' },
  { id: 'paste', label: '粘贴资料', hint: '文字、聊天总结、表格' },
  { id: 'manual', label: '手动记录', hint: '空白、模板、沿用条件' },
  { id: 'file', label: '导入文件', hint: '追加一份或整个目录' },
]

export type CaptureActionsProps = {
  onSelect: (action: CaptureActionId, trigger: HTMLButtonElement) => void
  disabled?: boolean | undefined
  heading?: string | undefined
}

function renderIcon(id: CaptureActionId) {
  switch (id) {
    case 'camera':
      return <CameraIcon size={20} />
    case 'paste':
      return <PasteIcon size={20} />
    case 'manual':
      return <EditIcon size={20} />
    case 'file':
      return <FolderImportIcon size={20} />
  }
}

export function CaptureActions({
  onSelect,
  disabled = false,
  heading = '继续工作',
}: CaptureActionsProps) {
  const headingId = useId()
  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.heading}>{heading}</h2>
      <div className={styles.grid}>
        {CAPTURE_ACTION_LIST.map((item) => {
          const extraClass =
            item.id === 'camera'
              ? styles.primary
              : item.id === 'file'
                ? styles.fileCard
                : ''
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              className={`${styles.card} ${extraClass}`}
              data-capture-action={item.id}
              onClick={(event) => onSelect(item.id, event.currentTarget)}
            >
              <span className={styles.titleRow}>
                {renderIcon(item.id)}
                <span>{item.label}</span>
              </span>
              <span className={styles.hint}>{item.hint}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
