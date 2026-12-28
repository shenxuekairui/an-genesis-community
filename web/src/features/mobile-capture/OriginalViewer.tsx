import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { JournalIcon } from '../../ui/JournalIcon.tsx'
import styles from './original-gallery.module.css'

type Props = {
  index: number
  count: number
  label: string
  url: string | undefined
  confirmRemove: boolean
  onClose: () => void
  onNavigate: (next: number) => void
  onRemove: () => void
  onRetake: (() => void) | undefined
}

export function OriginalViewer({ index, count, label, url, confirmRemove, onClose, onNavigate,
  onRemove, onRetake }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const [removing, setRemoving] = useState(confirmRemove)
  const [zoom, setZoom] = useState(false)
  const [failed, setFailed] = useState(false)
  const showImage = url && !failed
  const dismiss = () => removing ? setRemoving(false) : onClose()

  useLayoutEffect(() => {
    const el = dialog.current!
    if (el.showModal) el.showModal()
    else el.setAttribute('open', '')
    return () => {
      if (el.open) el.close?.()
    }
  }, [])

  useLayoutEffect(() => {
    const frame = stage.current
    if (frame) {
      frame.scrollLeft = (frame.scrollWidth - frame.clientWidth) / 2
      frame.scrollTop = (frame.scrollHeight - frame.clientHeight) / 2
    }
  }, [zoom])

  useLayoutEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>('[data-safe-action]')?.focus({ preventScroll: true })
  }, [removing])

  return createPortal(<dialog ref={dialog} data-original-viewer="" aria-label="原件预览" className={styles.viewer}
    onCancel={event => { event.preventDefault(); dismiss() }}>
    <header>
      <button type="button" onClick={dismiss} aria-label={removing ? '返回预览' : '关闭预览'}>
        <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" stroke="currentColor"
          strokeWidth="1.7" fill="none"><path d="m6 6 12 12M6 18 18 6" /></svg>
      </button>
      <span aria-live="polite">第 {index + 1} / {count} 项</span>
      {showImage && !removing ? <button type="button" onClick={() => setZoom(!zoom)}>
        {zoom ? '还原' : '放大'}</button> : <span />}
    </header>
    <div className={styles.stage} ref={stage}>
      {showImage ? <button type="button" className={styles.image} data-zoom={zoom}
        disabled={removing} aria-label={zoom ? '还原图片' : '放大图片'} onClick={() => setZoom(!zoom)}>
        <img alt={label} src={url} onError={() => setFailed(true)} />
      </button> : <div className={styles.unavailable}><JournalIcon name="attach" size={32} />
        <strong>{label}</strong><span>此原件暂时无法预览</span></div>}
    </div>
    {!removing && count > 1 && <nav aria-label="浏览原件">
      <button type="button" aria-label="上一项" disabled={!index} onClick={() => onNavigate(index - 1)}>
        <JournalIcon name="arrow" /></button>
      <span>{zoom ? '拖动查看细节' : showImage ? '轻点图片放大' : '原件信息'}</span>
      <button type="button" aria-label="下一项" disabled={index === count - 1} onClick={() => onNavigate(index + 1)}>
        <JournalIcon name="arrow" /></button>
    </nav>}
    <footer>
      {removing ? <>
        <strong>从当前草稿移除第 {index + 1} 项？</strong>
        <p>本机原件和已保存的版本都会保留。</p>
        <div className={styles.actions}>
          <button type="button" data-safe-action onClick={() => setRemoving(false)}>取消</button>
          <button type="button" className={styles.remove} onClick={onRemove}>确认移除</button>
        </div>
      </> : <>
        <p>仅在本机预览，保留不会发送。</p>
        <div className={styles.actions}>
          <button type="button" className={styles.remove} onClick={() => setRemoving(true)}>移除</button>
          {onRetake && <button type="button" data-testid="mobile-capture-retake-selected-btn" onClick={onRetake}>
            <JournalIcon name="camera" size={18} />重拍</button>}
          <button type="button" data-safe-action className={styles.keep} onClick={onClose}>
            <JournalIcon name="done" size={18} />保留</button>
        </div>
      </>}
    </footer>
  </dialog>, document.body)
}
