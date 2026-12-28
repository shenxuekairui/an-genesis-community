import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from '../ui/Dialog.tsx'
import { Snapshot } from './ConfirmedHistory.tsx'
import { checkedBodies, MobileBodyComparison } from './MobileBodyComparison.tsx'
import { readHit, type RecordHit } from './mobile-revisions.ts'
import { readDeliveryWindow, type DeliveryStatus } from './delivery-history.ts'
import { grantDenied } from './delivery-grant.ts'
import history from './confirmed-history.module.css'
import styles from './mobile-catalog.module.css'

export type Selection = RecordHit & { trigger: HTMLButtonElement }

type Props = {
  selection: Selection, generation: string, signal: AbortSignal,
  onClose: () => void, onExpired: () => void, paused?: boolean,
  receipt?: {
    store: Parameters<typeof readDeliveryWindow>[0],
    open: (row: DeliveryStatus, versions: ReturnType<typeof checkedBodies>['versions']) => void,
  } | undefined,
}

// Catalog access is read-only. Only a verified local delivery operation can
// open the existing native editor. Search pages never supply a write target.
function ReceiptLookup({ recordId, generation, signal, store, onExpired, onFound }: {
  recordId: string, generation: string, signal: AbortSignal, store: Parameters<typeof readDeliveryWindow>[0],
  onExpired: () => void, onFound: (row: DeliveryStatus) => void,
}) {
  const [cursor, setCursor] = useState<{ next: string, seen: ReadonlySet<string> }>()
  const [state, setState] = useState<'ready' | 'reading' | 'failed' | 'missing'>('ready')
  const pending = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => { pending.current?.abort() }, [signal, store])

  async function lookup() {
    if (pending.current || signal.aborted) return
    const controller = new AbortController()
    pending.current = controller
    const lifetime = AbortSignal.any([signal, controller.signal])
    setState('reading')
    try {
      if (generation !== store.generation) return onExpired()
      const page = await readDeliveryWindow(store, cursor?.next ?? null, lifetime, { recordId }, cursor?.seen ?? new Set())
      if (lifetime.aborted) return
      if (generation !== store.generation) return onExpired()
      if (page.items.length > 1) throw new Error('INVALID_RESPONSE')
      if (page.items[0]) return onFound(page.items[0])
      setCursor(page.next ? { next: page.next, seen: page.seen } : undefined)
      setState(page.next ? 'ready' : 'missing')
    } catch (error) {
      if (lifetime.aborted) return
      if (grantDenied(error)) onExpired()
      else setState('failed')
    } finally {
      pending.current = null
    }
  }

  return <>
    <p>若这条笔记由本机发送，可凭回执打开最新正文并处理修改。</p>
    <button type="button" className={history.retry} disabled={state === 'reading'} onClick={() => void lookup()}>
      {state === 'reading' ? '正在核对…' : cursor ? '继续查找更早回执' : '核对本机回执'}
    </button>
    {state === 'failed' && <p role="alert">暂时无法核对本机回执，请重试。</p>}
    {state === 'missing' && <p role="status">未找到对应的本机回执。请在电脑端或原发送设备上修改。</p>}
  </>
}

function Read({ selection, generation, signal, onClose, onExpired, paused, receipt }: Props) {
  const [result, setResult] = useState<ReturnType<typeof checkedBodies> | string>()
  const [comparing, setComparing] = useState(false)
  const callbacks = useRef({ onClose, onExpired, paused, comparing })
  useLayoutEffect(() => {
    callbacks.current = { onClose, onExpired, paused, comparing }
  }, [onClose, onExpired, paused, comparing])
  useLayoutEffect(() => {
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const clear = () => {
      setResult(undefined)
      setComparing(false)
    }
    clear()
    const revoke = () => {
      cancel()
      clear()
    }
    const back = (event: Event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (callbacks.current.paused) return
      if (callbacks.current.comparing) return setComparing(false)
      cancel()
      callbacks.current.onClose()
    }
    signal.addEventListener('abort', revoke, { once: true })
    window.addEventListener('eln-device-back', back, true)
    void Promise.resolve().then(async () => {
      if (controller.signal.aborted || signal.aborted) return
      try {
        const rows = await readHit(generation, selection, controller.signal)
        if (controller.signal.aborted || signal.aborted) return
        setResult(checkedBodies(selection, rows))
      } catch (error) {
        if (controller.signal.aborted || signal.aborted) return
        const code = error instanceof Error ? error.message : ''
        if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') callbacks.current.onExpired()
        else setResult(code === 'RECORD_UNAVAILABLE'
          ? '无法核对记录号或版本，请重新查找。' : '未能读取完整版本历史，请稍后重试。')
      }
    })
    return () => {
      cancel()
      signal.removeEventListener('abort', revoke)
      window.removeEventListener('eln-device-back', back, true)
    }
  }, [selection, generation, signal])
  if (signal.aborted) return null
  if (!result) return <p role="status">正在核对命中版本…</p>
  if (typeof result === 'string') return <p role="alert">{result}</p>
  const { versions } = result
  const initialVersion = selection.latest ? versions.length : selection.version
  return <>
    <label>完整记录号
      <textarea className={styles.recordId} rows={2} readOnly value={selection.recordId}
        onFocus={event => event.currentTarget.select()} />
    </label>
    {selection.latest ? <p>只读 · 按记录号打开，本次读到第 {versions.length} 版</p> :
      <p>只读 · 查找命中第 {selection.version} 版{versions.length > selection.version && '，另有更新版本'}</p>}
    <MobileBodyComparison {...result} initialVersion={initialVersion} comparing={comparing}
      onChange={setComparing} disabled={!!paused} />
    <div hidden={comparing}><Snapshot versions={versions} initialVersion={initialVersion} /></div>
    {!comparing && !paused && receipt && versions[0]?.kind === 'note' &&
      <ReceiptLookup recordId={selection.recordId} generation={generation} signal={signal} store={receipt.store}
        onExpired={onExpired} onFound={row => receipt.open(row, versions)} />}
  </>
}

// Dialog needs the open-to-closed transition to restore the original button.
export function MobileRecordDialog({ selection, ...props }: Omit<Props, 'selection'> & {
  selection: Selection | undefined,
}) {
  return createPortal(<Dialog open={!!selection && !props.paused} title="记录版本" returnFocusTo={selection?.trigger}
    onClose={props.onClose}>
    {selection && <Read key={props.generation + '/' + selection.recordId + '/' + (selection.version ?? 'latest')}
      selection={selection} {...props} />}
  </Dialog>, document.body)
}
