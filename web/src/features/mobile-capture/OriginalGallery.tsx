import { createContext, useContext, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { JournalIcon } from '../../ui/JournalIcon.tsx'
import { reconcileItemsWithLimits, type CaptureItem, type CaptureLimits } from '../../views/capture/index.ts'
import { OriginalViewer } from './OriginalViewer.tsx'
import styles from './original-gallery.module.css'

export type GalleryHandle = { focus: (id: string) => void, open: (id: string, confirmRemove?: boolean) => void }

type Preview = { file: File, url: string }
export const PhotoAction = createContext<((props: Pick<Props, 'items' | 'urls' | 'disabled'>) => ReactNode) | null>(null)
const emptyUrls = new Map<string, string>()

// The ordered list and the filmstrip share the same local URL. A retake can reuse
// an item ID, so never expose the previous File while the new URL is being made.
export function usePhotoUrls(items: readonly CaptureItem[], limits: CaptureLimits, scope: string | null) {
  const cache = useRef(new Map<string, Preview>())
  const [result, setResult] = useState<{ items: typeof items, limits: CaptureLimits, scope: string,
    urls: ReadonlyMap<string, string> }>()
  useLayoutEffect(() => {
    const current = cache.current
    return () => {
      for (const { url } of current.values()) URL.revokeObjectURL(url)
      current.clear()
    }
  }, [scope])
  useLayoutEffect(() => {
    if (scope === null || typeof URL.createObjectURL !== 'function') {
      setResult(undefined)
      return
    }
    const urls = new Map<string, string>()
    const current = cache.current
    for (const item of reconcileItemsWithLimits(items, limits)) {
      if (item.kind !== 'file' || item.uploadDecision !== 'managed' || item.limitStatus === 'over_hard_limit' ||
          !/^image\/(jpeg|png|webp|avif|gif|bmp)$/i.test(item.mediaType) ||
          item.mediaType.toLowerCase() !== item.file.type.toLowerCase()) continue
      const cached = current.get(item.id)
      if (cached?.file !== item.file) {
        const url = URL.createObjectURL(item.file)
        if (cached) URL.revokeObjectURL(cached.url)
        current.set(item.id, { file: item.file, url })
        urls.set(item.id, url)
      } else {
        urls.set(item.id, cached.url)
      }
    }
    for (const [id, { url }] of current) {
      if (!urls.has(id)) {
        URL.revokeObjectURL(url)
        current.delete(id)
      }
    }
    setResult({ items, limits, scope, urls })
  }, [items, limits, scope])
  return result?.items === items && result.limits === limits && result.scope === scope ? result.urls : emptyUrls
}

type Props = {
  handle: RefObject<GalleryHandle | null>
  items: readonly CaptureItem[]
  urls: ReadonlyMap<string, string>
  selected: string | null
  disabled: boolean
  cameraUnavailable: boolean
  onSelect: (id: string) => void
  onRemove: (item: CaptureItem) => void
  onRetake: (id: string) => void
}

export function originalLabel(item: CaptureItem) {
  return item.kind === 'file' ? item.name : '外链 ' + item.locator.slice(0, 24)
}

function Thumbnail({ url, label }: { url?: string | undefined, label: string }) {
  const [failed, setFailed] = useState(false)
  if (!url || failed) return <span className={styles.placeholder}><JournalIcon name="attach" />
    <span>{failed ? '无法预览' : label}</span></span>
  return <img src={url} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
}

export function OriginalGallery({ handle, items, urls, selected, disabled, cameraUnavailable,
  onSelect, onRemove, onRetake }: Props) {
  const [review, setReview] = useState<{ item: CaptureItem, confirmRemove: boolean } | null>(null)
  const renderAction = useContext(PhotoAction)
  const strip = useRef<HTMLDivElement>(null)
  const previous = useRef(items.length)
  const index = review ? items.indexOf(review.item) : -1
  function open(id: string, confirmRemove = false) {
    const item = items.find(entry => entry.id === id)
    if (!item || disabled) return
    onSelect(id)
    setReview({ item, confirmRemove })
  }
  useImperativeHandle(handle, () => ({
    open,
    focus(id) {
      const position = items.findIndex(entry => entry.id === id)
      if (position >= 0) strip.current?.querySelectorAll('button')[position]?.focus()
    },
  }))

  useLayoutEffect(() => {
    if (disabled || index < 0) setReview(null)
    const row = strip.current
    const target = items.length > previous.current ? row?.lastElementChild : row?.querySelector('[data-selected="true"]')
    previous.current = items.length
    if (!row || !target) return
    const box = row.getBoundingClientRect()
    const tile = target.getBoundingClientRect()
    if (tile.right > box.right) row.scrollLeft += tile.right - box.right + 4
    if (tile.left < box.left) row.scrollLeft -= box.left - tile.left + 4
  }, [disabled, index, items, selected])

  return <section className={styles.gallery} aria-label="已拍原件与选中项" data-testid="mobile-capture-selection-strip">
    <div className={styles.caption}><strong>原件 · {items.length}</strong>
      {renderAction?.({ items, urls, disabled }) ?? <span>轻点查看或重拍</span>}
    </div>
    <div ref={strip} className={styles.strip}>
      {items.map((item, i) => {
        const url = urls.get(item.id)
        return <button key={item.id} type="button" className={styles.tile} disabled={disabled}
          aria-haspopup="dialog" aria-pressed={selected === item.id} data-selected={selected === item.id}
          aria-label={`查看第 ${i + 1} 项 · ${originalLabel(item)}`}
          data-testid={'mobile-capture-select-item-' + item.id} onClick={() => open(item.id)}>
          <Thumbnail key={url ?? 'file'} url={url} label={originalLabel(item)} />
          <span className={styles.number}>{i + 1}</span>
        </button>
      })}
    </div>
    {review && index >= 0 && !disabled && <OriginalViewer key={review.item.id}
      index={index} count={items.length} label={originalLabel(review.item)} url={urls.get(review.item.id)}
      confirmRemove={review.confirmRemove} onClose={() => setReview(null)}
      onNavigate={next => open(items[next]!.id)}
      onRemove={() => { setReview(null); onRemove(review.item) }}
      onRetake={review.item.kind === 'file' && !cameraUnavailable
        ? () => { setReview(null); onRetake(review.item.id) } : undefined} />}
  </section>
}
