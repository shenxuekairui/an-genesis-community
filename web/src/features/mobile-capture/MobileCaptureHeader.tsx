import type { ReactNode } from 'react'
import { SaveStatus, type SaveStatusProps } from '../../ui/SaveStatus.tsx'
import { BackIcon } from '../../ui/Icons.tsx'
import type { MobileCapturePageProps } from './types.ts'
import styles from './mobile-capture.module.css'

type Version = { base: number, current: number }

export function CaptureVersion({ base, current }: Version) {
  return (
    <span className={styles.draftMetaBadge} data-testid="mobile-capture-version-badge">
      基线 v{base} · 状态 v{current}
    </span>
  )
}

type Props = SaveStatusProps & Version & {
  notebook?: MobileCapturePageProps['notebook']
  headingId: string
  embedded: boolean
  dirty: boolean
  children: ReactNode
}

export function MobileCaptureHeader({
  notebook, embedded, headingId, dirty, base, current, children, ...status
}: Props) {
  const state = status.value.state
  const simple = embedded && (state === 'unsaved' || state === 'local')
  return (
    <div className={styles.statusBar}>
      {notebook && <button type="button" aria-label="草稿列表" onClick={notebook.back}
        className={styles.listBack}><BackIcon size={20} />草稿</button>}
      <div className={styles.statusLead}>
        {embedded ? (
          <h1 id={headingId} className={styles.workbenchHeading}>快记</h1>
        ) : (
          <>
            <h2 id={headingId} className={styles.workbenchHeading}>手机快记与拍照</h2>
            <CaptureVersion base={base} current={current} />
          </>
        )}
        {simple ? (
          <span className={styles.localState} role="status" data-save-state={state}>
            {dirty ? '未保存' : state === 'local' ? '已存本机' : '新草稿'}
          </span>
        ) : <SaveStatus {...status} />}
      </div>
      <div className={styles.statusActions}>{children}</div>
    </div>
  )
}
