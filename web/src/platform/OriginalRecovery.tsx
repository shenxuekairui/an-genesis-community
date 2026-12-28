import { useLayoutEffect, useRef, useState } from 'react'
import type { DraftInput } from '../../../contracts/drafts.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import styles from './device-notebook.module.css'

type Store = Awaited<ReturnType<typeof openDeviceDrafts>>
type Slots = Awaited<ReturnType<Store['recover']>>
const messages = { interrupted: '写入中断', missing: '原件缺失', unavailable: '无法核实' }

type Props = {
  store: Store, busy: boolean, signal: AbortSignal, onExpired: () => void,
  onOpen: (files: DraftInput['files']) => void,
}

export function OriginalRecovery(props: Props) {
  const { store, signal } = props
  const [binding, setBinding] = useState({ store, signal, serial: 0 })
  if (binding.store !== store || binding.signal !== signal) {
    setBinding({ store, signal, serial: binding.serial + 1 })
    return null
  }
  return <Recovery key={binding.serial} {...props} />
}

function Recovery({ store, busy, signal, onExpired, onOpen }: Props) {
  const [slots, setSlots] = useState<Slots>()
  const [selection, setSelection] = useState<string[]>([])
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(false)
  const reading = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    function lock() {
      reading.current?.abort()
      setSlots(undefined)
      setSelection([])
    }
    signal.addEventListener('abort', lock, { once: true })
    return () => {
      signal.removeEventListener('abort', lock)
      reading.current?.abort()
    }
  }, [signal])

  async function scan() {
    if (signal.aborted || reading.current || busy) return
    const request = new AbortController()
    reading.current = request
    setSlots(undefined)
    setSelection([])
    setLoading(true)
    setError(false)
    try {
      const items = await store.recover()
      if (!request.signal.aborted) setSlots(items)
    } catch (cause) {
      if (request.signal.aborted) return
      if (cause instanceof Error && ['STALE_SESSION', 'SESSION_EXPIRED'].includes(cause.message)) onExpired()
      else setError(true)
    } finally {
      reading.current = null
      if (!request.signal.aborted) setLoading(false)
    }
  }

  function useSelected() {
    if (!slots || !selection.length || signal.aborted || busy) return
    const files: DraftInput['files'] = []
    for (const id of selection) {
      const slot = slots.find(item => item.localFileId === id)
      if (slot?.state !== 'ready') return
      files.push(slot.receipt)
    }
    onOpen(files)
  }

  if (signal.aborted) return null
  return <details className={styles.originals}>
    <summary>找回本机原件</summary>
    <p>扫描当前账号的所有原件，包括已保存、重拍和中断后留下的文件。按勾选顺序加入新稿，旧稿保持不变。</p>
    <button type="button" disabled={busy || loading} onClick={() => void scan()}>
      {loading ? '正在核对原件…' : '扫描本机原件'}
    </button>
    {error && <p role="alert">无法核实原件，请检查存储空间并重试。</p>}
    {slots?.length === 0 && <p>未找到本机原件。</p>}
    {slots?.map(slot => {
      const key = slot.localFileId
      const index = selection.indexOf(key)
      return <label key={key}>
        <input type="checkbox" disabled={busy || slot.state !== 'ready'} checked={index !== -1}
          onChange={() => setSelection(ids => ids.includes(key) ? ids.filter(id => id !== key) : [...ids, key])} />
        <span>{slot.name} · {key.slice(0, 8)}<br/>
          批次 {slot.batch.slice(0, 8)} · 第 {slot.position + 1} 项 · {slot.state === 'ready'
            ? (index === -1 ? slot.receipt.bytes + ' 字节' : '已选第 ' + (index + 1) + ' 项')
            : messages[slot.state]}</span>
      </label>
    })}
    {!!slots?.length && <button type="button" disabled={!selection.length || busy}
      onClick={useSelected}>按选择顺序加入新稿</button>}
  </details>
}
