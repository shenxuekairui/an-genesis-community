import { useLayoutEffect, useRef, useState } from 'react'
import { AttachmentDownload } from './AttachmentDownload.tsx'
import { originalProblem, sourceReadError, type SourceReadError } from './source-read-error.ts'
import styles from './original-photo.module.css'

type Props = {
  position: number
  fileId: string
  name: string
  bytes: number
  sha256: string
  mediaType: string
  load: (fileId: string, bytes: number, sha256: string, signal: AbortSignal) => Promise<Blob>
  onLock: () => void
}

// The bound transport has verified the digest. Never let a file name,
// a server-provided content type or untrusted bytes choose an image decoder.
function imageType(header: Uint8Array, size: number) {
  const has = (offset: number, ...bytes: number[]) => bytes.every((b, i) => header[offset + i] === b)
  if (has(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (has(0, 0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10) && has(12, 73, 72, 68, 82)) return 'image/png'
  if (has(0, 82, 73, 70, 70) && has(8, 87, 69, 66, 80, 86, 80, 56) &&
      [32, 76, 88].includes(header[15] ?? -1) &&
      new DataView(header.buffer).getUint32(4, true) + 8 === size) return 'image/webp'
  return null
}

export function canPreviewPhoto(mediaType: string, bytes: number) {
  return ['image/jpeg', 'image/png', 'image/webp'].includes(mediaType) && Number.isSafeInteger(bytes) && bytes > 0
}

export function OriginalPhoto(props: Props) {
  const { mediaType, load, fileId, name, bytes, sha256 } = props
  // The same file can be revisited under another login with a new binding.
  const [binding, setBinding] = useState({ load, serial: 0 })
  if (binding.load !== load) {
    setBinding({ load, serial: binding.serial + 1 })
    return null
  }
  if (!canPreviewPhoto(mediaType, bytes)) return null
  return <Preview key={JSON.stringify([binding.serial, props.position, fileId, name, bytes, sha256, mediaType])} {...props} />
}

type Inactive = 'closed' | 'unsupported' | SourceReadError

function Preview({ position, fileId, name, bytes, sha256, mediaType, load, onLock }: Props) {
  const request = useRef<AbortController | null>(null)
  const [phase, setPhase] = useState<Inactive | 'loading' | { url: string, decoded: boolean }>('closed')
  useLayoutEffect(() => () => request.current?.abort(), [])

  function close(next: Inactive = 'closed') {
    request.current?.abort()
    request.current = null
    setPhase(next)
  }

  function lock() {
    close('locked')
    onLock()
  }

  async function show() {
    if (request.current || phase === 'locked') return
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    setPhase('loading')
    try {
      const blob = await load(fileId, bytes, sha256, signal)
      if (signal.aborted) return
      if (!(blob instanceof Blob) || blob.type !== 'application/octet-stream' || blob.size !== bytes) {
        throw new Error('INVALID_ORIGINAL')
      }
      const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer())
      if (signal.aborted) return
      const type = imageType(header, bytes)
      // Only a successfully verified original may fall back to an opaque
      // download. Never turn a failed transport or digest check into one.
      if (!type || type !== mediaType) return close('unsupported')
      const url = URL.createObjectURL(blob.slice(0, bytes, type))
      signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true })
      setPhase({ url, decoded: false })
    } catch (error) {
      if (signal.aborted) return
      const reason = sourceReadError(error)
      if (reason === 'locked') lock()
      else close(reason)
    }
  }

  if (phase === 'locked') return <p role="alert">登录已失效，请重新登录。</p>
  const opened = typeof phase === 'object'
  const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/webp' ? 'webp' : 'png'
  return <div className={styles.photo}>
    {opened || phase === 'loading'
      ? <button type="button" onClick={() => close()}>{opened ? '关闭原图' : '取消加载'}</button>
      : <button type="button" onClick={show}>查看原图</button>}
    {phase === 'loading' && <p role="status">正在读取原图…</p>}
    {phase === 'failed' && <p role="alert">无法显示这张原图，请稍后重试。</p>}
    {(phase === 'missing' || phase === 'denied') && <p role="alert">{originalProblem(phase)}</p>}
    {phase === 'unsupported' && <>
      <p role="alert">无法预览这张图片。可下载原件，文件名以 .bin 结尾，内容不变。</p>
      <AttachmentDownload position={position} fileId={fileId} mediaType="application/octet-stream"
        bytes={bytes} sha256={sha256} load={load} onLock={lock} />
    </>}
    {opened && phase.decoded && <a href={phase.url} download={'an-genesis-' + sha256.slice(0, 12) + '.' + extension}>
      下载原图
    </a>}
    {opened && <img key={phase.url} alt={name} src={phase.url}
      onLoad={() => setPhase(current => current === phase ? { ...phase, decoded: true } : current)}
      onError={() => close('unsupported')} />}
  </div>
}
