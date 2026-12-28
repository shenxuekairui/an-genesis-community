import { Capacitor, registerPlugin } from '@capacitor/core'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { PhotoAction } from '../features/mobile-capture/OriginalGallery.tsx'
import type { CaptureItem } from '../views/capture/index.ts'
import type { mobileOriginals } from './mobile-originals.ts'
import { createPhotoAiPort } from './photo-ai-port.ts'
import { PhotoAnalysis } from './PhotoAnalysis.tsx'
import type { PhotoAiPort, PhotoAiRequest, PhotoChoice } from './photo-ai-types.ts'
import styles from './photo-ai-entry.module.css'

type Bound = {
  life: AbortController
  originals: ReturnType<typeof mobileOriginals>
  generation: string
}
type Access = { connection: Bound, offline: boolean, paused: boolean, expire: () => void }
type Gallery = { items: readonly CaptureItem[], urls: ReadonlyMap<string, string>, disabled: boolean }
const native = registerPlugin<{
  request(args: PhotoAiRequest): Promise<{ status: number, body: string }>
}>('DevicePhotoAi')

export function PhotoAiEntry({ children, ...access }: Access & { children: ReactNode }) {
  if (!Capacitor.isPluginAvailable('DevicePhotoAi')) return children
  return <PhotoAction.Provider value={gallery => <Action {...access} {...gallery} />}>
    {children}
  </PhotoAction.Provider>
}

function Action({ connection, offline, paused, expire, items, urls, disabled }: Access & Gallery) {
  const [dialog, setDialog] = useState<{ port: PhotoAiPort, photos: PhotoChoice[] }>()
  const trigger = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const { life: { signal }, originals, generation } = connection
  const photos = items.flatMap(item => {
    const url = urls.get(item.id)
    return url && item.kind === 'file' && /^image\/(jpeg|png|webp)$/i.test(item.file.type)
      ? [{ id: item.id, url, file: item.file }] : []
  })

  const blocked = paused || disabled || !photos.length
  useLayoutEffect(() => {
    // The editor remains inert until the native modal has left the DOM.
    if (!restoreFocus.current || dialog || blocked || signal.aborted) return
    restoreFocus.current = false
    if (!document.activeElement || document.activeElement === document.body) {
      trigger.current?.focus({ preventScroll: true })
    }
  }, [dialog, blocked, signal])

  function open() {
    if (signal.aborted || blocked || dialog) return
    // Each opening owns a fresh set of upload/confirmation keys. Bind only
    // the actual files on this strip, never files found by matching a name.
    const port = createPhotoAiPort({
      generation, request: args => native.request(args),
      expire: () => { if (!signal.aborted) expire() },
      resolve: photo => {
        if (!photos.some(p => p.id === photo.id && p.file === photo.file)) throw new Error('INVALID_INPUT')
        return originals.photo(photo.file, generation)
      },
    })
    setDialog({ port, photos })
  }

  if (!photos.length && !dialog) return <span>轻点查看或重拍</span>
  return <>
    <button ref={trigger} type="button" className={styles.action} onClick={open}
      disabled={blocked} aria-haspopup="dialog">
      <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round">
        <path d="M10 4c0 6-2 8-8 9 6 1 8 3 8 9 1-6 3-8 9-9-6-1-8-3-9-9Zm9-2v6m-3-3h6" />
      </svg>
      AI 解析照片
    </button>
    {dialog && !signal.aborted && <PhotoAnalysis photos={dialog.photos} port={dialog.port}
      offline={offline} paused={paused} signal={signal} onClose={() => {
        restoreFocus.current = true
        setDialog(undefined)
      }} />}
  </>
}
