import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from '../ui/Dialog.tsx'
import type { openDeviceDrafts } from './device-drafts.ts'
import type { DeliveryStatus } from './delivery-history.ts'
import { grantDenied } from './delivery-grant.ts'
import styles from './delivery-history.module.css'

type Store = Awaited<ReturnType<typeof openDeviceDrafts>>
type Selection = { row: DeliveryStatus, trigger: HTMLButtonElement }
type Props = {
  store: Store, signal: AbortSignal, onClose: () => void, onExpired: () => void,
  fallback: () => HTMLElement | null, selection: Selection | undefined, paused?: boolean,
}

// The account-bound draft bridge validates the full local history, including
// unique operations, unique versions and the missing-original manifest.
async function readLocal(store: Store, row: DeliveryStatus, signal: AbortSignal) {
  signal.throwIfAborted()
  const generation = store.generation
  const { draftId, operationId, version } = row
  const history = await store.history(draftId)
  signal.throwIfAborted()
  if (store.generation !== generation) throw new Error('STALE_SESSION')
  const saved = history.find(item => item.operationId === operationId)
  if (!saved || saved.version !== version || saved.input.draftId !== draftId ||
      saved.input.expectedVersion !== version - 1 || saved.input.external.length) {
    throw new Error('VERSION_CONFLICT')
  }
  const missing = new Set(saved.missing)
  return {
    text: saved.input.text,
    files: saved.input.files.map(({ localFileId, name, bytes, sha256 }) => ({
      localFileId, name, bytes, sha256, missing: missing.has(localFileId),
    })),
  }
}

function Read({ store, signal, row, onClose, onExpired, paused }: Omit<Props, 'selection' | 'fallback'> & { row: DeliveryStatus }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof readLocal>> | null>()
  const callbacks = useRef({ onClose, onExpired, paused })
  useLayoutEffect(() => { callbacks.current = { onClose, onExpired, paused } }, [onClose, onExpired, paused])
  useLayoutEffect(() => {
    const controller = new AbortController()
    const request = AbortSignal.any([signal, controller.signal])
    function back(event: Event) {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (callbacks.current.paused) return
      controller.abort()
      callbacks.current.onClose()
    }
    window.addEventListener('eln-device-back', back, true)
    void readLocal(store, row, request).then(value => {
      if (!request.aborted) setResult(value)
    }, error => {
      if (signal.aborted) return
      if (grantDenied(error)) {
        if (!request.aborted) callbacks.current.onClose()
        onExpired()
      } else if (!request.aborted) setResult(null)
    })
    return () => {
      controller.abort()
      window.removeEventListener('eln-device-back', back, true)
    }
  }, [store, signal, row])
  if (result === undefined) return <p role="status">正在核对本机版本…</p>
  if (!result) return <p role="alert">无法核对这条发送记录对应的本机版本。请刷新后重试。</p>
  return <div className={styles.snapshot}>
    <strong>本机草稿 · 第 {row.version} 版</strong>
    <p>只读。这里显示本次选定的正文和附件清单。请在发送记录中核对是否送达。</p>
    <p dir="auto" className={styles.text}>{result.text || '无正文'}</p>
    {result.files.length > 0 && <ol>{result.files.map(file =>
      <li key={file.localFileId}><bdi>{file.name}</bdi> · {file.bytes} 字节
        <div>保存时的 SHA-256 <code dir="ltr">{file.sha256}</code></div>
        {file.missing && <strong>原件缺失或校验失败</strong>}
      </li>)}</ol>}
  </div>
}

export function LocalDeliverySnapshot({ selection, fallback, ...props }: Props) {
  return createPortal(<Dialog open={!!selection && !props.paused} title="本机发送版本" returnFocusTo={selection?.trigger}
    onClose={props.onClose} getFallbackFocusTarget={fallback}>
    {selection && <Read key={selection.row.operationId} row={selection.row} {...props} />}
  </Dialog>, document.body)
}
