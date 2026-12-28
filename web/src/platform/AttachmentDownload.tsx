import { useLayoutEffect, useRef, useState } from 'react'
import { originalProblem, sourceReadError, type SourceReadError } from './source-read-error.ts'
import styles from './source-shelf.module.css'

type Props = {
  position: number, fileId: string, bytes: number, sha256: string, mediaType: string,
  load: (fileId: string, bytes: number, sha256: string, signal: AbortSignal) => Promise<Blob>
  onLock: () => void
}

// The session client checks the authenticated file size and digest. Never
// render arbitrary attachments inline or inherit a path or suffix from a name.
export function AttachmentDownload({ position, fileId, bytes, sha256, mediaType, load, onLock }: Props) {
  const current = useRef<AbortController | null>(null)
  const [phase, setPhase] = useState<'idle' | 'loading' | SourceReadError>('idle')
  useLayoutEffect(() => {
    setPhase('idle')
    return () => {
      current.current?.abort()
      current.current = null
    }
  }, [load, position, fileId, bytes, sha256, mediaType])

  function cancel() {
    current.current?.abort()
    current.current = null
    setPhase('idle')
  }

  async function download() {
    if (phase === 'loading' || phase === 'locked') return
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    const { signal } = controller
    setPhase('loading')
    try {
      const blob = await load(fileId, bytes, sha256, signal)
      if (signal.aborted) return
      if (!(blob instanceof Blob) || blob.type !== 'application/octet-stream' ||
          blob.size !== bytes || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('INVALID_ORIGINAL')
      const link = document.createElement('a')
      const suffix = mediaType === 'text/plain' ? '.txt' : '.bin'
      link.download = 'an-genesis-' + position + '-' + sha256.slice(0, 12) + suffix
      const url = URL.createObjectURL(blob)
      const timer = window.setTimeout(() => controller.abort(), 1000)
      signal.addEventListener('abort', () => {
        window.clearTimeout(timer)
        URL.revokeObjectURL(url)
      }, { once: true })
      link.href = url
      link.click()
      setPhase('idle')
    } catch (error) {
      if (signal.aborted) return
      controller.abort()
      const reason = sourceReadError(error)
      setPhase(reason)
      if (reason === 'locked') onLock()
    }
  }

  if (phase === 'locked') return <p role="alert">登录已失效，请重新登录。</p>
  return <>
    {phase === 'loading' ? <>
      <button className={styles.trace} type="button" onClick={cancel}>取消下载附件 {position}</button>
      <p role="status">正在读取并核对附件…</p>
    </> : <button className={styles.trace} type="button" onClick={download}>下载附件 {position}</button>}
    {phase === 'failed' && <p role="alert">无法下载这份附件，请检查网络或重新打开来源后重试。</p>}
    {(phase === 'missing' || phase === 'denied') && <p role="alert">{originalProblem(phase)}</p>}
  </>
}
