import { useLayoutEffect, useRef, useState } from 'react'
import { Dialog } from '../ui/Dialog.tsx'
import type { PendingPort } from './pending-port.ts'
import styles from './pending-transfers.module.css'

type Props = { port: PendingPort, offline: boolean, onLock: () => void, onBusyChange?: (busy: boolean) => void }
type Page = Awaited<ReturnType<PendingPort['list']>>
type Item = Page['items'][number]
type Cursor = NonNullable<Page['after']>

function expired(error: unknown) {
  const lost = (code: unknown) => code === 'STALE_SESSION' || code === 'SESSION_EXPIRED'
  return lost(error) || !!(error && typeof error === 'object' &&
    (('code' in error && lost(error.code)) || ('message' in error && lost(error.message))))
}

function blocked(item: Item, now: number) {
  if (item.damaged) return '本机数据不完整，无法续传。请保留本机副本。'
  if (item.overLimit) return '原件超过当前大小上限，无法续传。'
  if (item.notBefore > now) {
    const date = new Date(item.notBefore)
    return Number.isFinite(date.getTime()) ? '请在 ' + date.toLocaleString('zh-CN') + ' 后重试。' : '暂时无法续传。'
  }
  return null
}

function Summary({ item }: { item: Item }) {
  const text = Array.from(item.text.slice(0, 200))
  return <div className={styles.summary}>
    <strong>{item.damaged ? '待核实版本' : item.kind === 'note' ? '实验手记' : '记录关联'} · 版本 {item.version}（最新版 {item.latest}）</strong>
    {text.length > 0 && <p>{text.slice(0, 96).join('')}{text.length > 96 && '…'}</p>}
    <small>草稿 <bdi>{item.draftId}</bdi></small>
    {item.kind === 'reference' && item.targets.map(target =>
      <small key={target.id}>目标 <bdi>{target.id}</bdi> · 版本 {target.baseVersion}</small>)}
    <small>{item.fileCount} 份原件 · {item.externalCount} 个外部位置</small>
    {item.received && <p className={styles.warning}>已收到部分来源回执，完整同步尚未确认。</p>}
    {item.largeCount > 0 && <p className={styles.warning}>{item.largeCount} 份原件超过大文件提示阈值，续传前需确认。</p>}
  </div>
}

export function PendingTransfers(props: Props) {
  const { port } = props
  // Never retain a previous session's list, selection or consent across bindings.
  const [binding, setBinding] = useState({ port, serial: 0 })
  if (port !== binding.port) {
    setBinding({ port, serial: binding.serial + 1 })
    return null
  }
  return <Queue key={binding.serial} {...props} />
}

function Queue({ port, offline, onLock, onBusyChange }: Props) {
  const [history, setHistory] = useState<Cursor[]>([])
  const [page, setPage] = useState<Page>()
  const [failed, setFailed] = useState(false)
  const [locked, setLocked] = useState(false)
  const refresh = useRef<HTMLButtonElement>(null)
  const [selection, setSelection] = useState<{ item: Item, trigger: HTMLButtonElement }>()
  const selected = selection?.item
  const [consent, setConsent] = useState(false)
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState<{ message: string, error?: boolean }>()
  const [now, setNow] = useState(Date.now)
  const attempt = useRef<AbortController | null>(null)
  const lock = useRef(onLock)
  useLayoutEffect(() => { lock.current = onLock }, [onLock])
  useLayoutEffect(() => () => attempt.current?.abort(), [])

  function invalidate() {
    setLocked(true)
    lock.current()
  }

  useLayoutEffect(() => {
    if (locked) return
    const controller = new AbortController()
    const { signal } = controller
    async function read() {
      try {
        const result = await port.list(history.at(-1), signal)
        if (signal.aborted) return
        const next = result.after
        if (next && history.some(c => c.draftId === next.draftId && c.version === next.version)) {
          throw new Error('INVALID_CURSOR')
        }
        setNow(Date.now())
        setPage(result)
      } catch (error) {
        if (signal.aborted) return
        if (expired(error)) invalidate()
        else setFailed(true)
      }
    }
    void read()
    return () => controller.abort()
  }, [port, history, locked])

  useLayoutEffect(() => {
    if (!page || locked) return
    const next = Math.min(...page.items.map(item => item.notBefore).filter(time => time > now))
    if (!Number.isFinite(next)) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, next - Date.now()))
    return () => window.clearTimeout(timer)
  }, [page, now, locked])

  function navigate(cursors: Cursor[], message?: string) {
    setNotice(message ? { message } : undefined)
    setFailed(false)
    setPage(undefined)
    setHistory(cursors)
  }

  function close() {
    if (attempt.current) {
      attempt.current.abort()
      attempt.current = null
      setNotice({ message: '已停止本次续传。本机副本已保留，请刷新核实同步状态。' })
    }
    setSending(false)
    setSelection(undefined)
    setConsent(false)
  }

  async function resume() {
    if (!selected || offline || attempt.current || blocked(selected, Date.now()) ||
        (selected.largeCount > 0 && !consent)) return
    const controller = new AbortController()
    attempt.current = controller
    // Publish synchronously so a peer exit request cannot observe an idle tab
    // while React is still rendering the transfer. Cancellation releases once.
    const release = () => onBusyChange?.(false)
    controller.signal.addEventListener('abort', release, { once: true })
    onBusyChange?.(true)
    setSending(true)
    try {
      await port.resume(selected, consent, controller.signal)
    } catch (error) {
      if (controller.signal.aborted) return
      attempt.current = null
      close()
      if (expired(error)) invalidate()
      else if (error instanceof Error && error.message === 'POLICY_CHANGED') {
        setNotice({ message: '上传限制已变化。请重新加载页面后核对再续传，本机草稿仍保留。', error: true })
      } else if (error && typeof error === 'object' && 'code' in error && error.code === 'QUOTA_EXCEEDED') {
        setNotice({ message: '服务器可用空间仍不足。本机副本已保留，空间恢复后请刷新再续传。', error: true })
      } else if (error && typeof error === 'object' && 'code' in error && error.code === 'VERSION_CONFLICT') {
        setNotice({ message: '记录版本已变化，关联未确认。原目标和本机副本已保留，请先核对记录。', error: true })
      } else setNotice({ message: '续传未确认。本机副本已保留，请刷新后重试。', error: true })
      return
    } finally {
      controller.signal.removeEventListener('abort', release)
      if (!controller.signal.aborted) release()
    }
    if (controller.signal.aborted) return
    attempt.current = null
    close()
    navigate([], '已核实同步，其他版本未改动。')
  }

  if (locked) return <p role="alert">当前登录已失效，请重新登录。</p>
  return <section className={styles.queue} aria-label="待续传">
    <header>
      <h2>待续传</h2>
      <button ref={refresh} className={styles.button} type="button" disabled={!!selected} onClick={() => navigate([])}>刷新</button>
    </header>
    <p>每页检查 30 个本机版本，只列出已发起同步但还没有确认完成的版本。</p>
    {offline && <p className={styles.warning}>离线时可查看本机列表，联网并确认身份后可续传。</p>}
    {notice && <p role={notice.error ? 'alert' : 'status'}>{notice.message}</p>}
    {failed ? <p role="alert">暂时无法读取待续传列表，请刷新重试。</p> :
      !page ? <p role="status">正在读取本机版本…</p> : <>
        {!!page.local && <p role="status">本页另有 {page.local} 份仅本机草稿，尚未发起同步。请从“本机草稿”打开后同步。</p>}
        {!page.items.length && <p role="status">{page.after || history.length ? '本页没有待续传版本。' : '暂无待续传版本。'}</p>}
        <ul className={styles.items}>{page.items.map(item => {
          const reason = blocked(item, now)
          return <li key={item.draftId + '/' + item.version}>
            <div>
              <Summary item={item} />
              {reason && <p className={styles.warning}>{reason}</p>}
            </div>
            <button type="button" className={styles.button} disabled={!!reason || offline || !!selected}
              onClick={event => {
                setNotice(undefined)
                setConsent(false)
                setSelection({ item, trigger: event.currentTarget })
              }}>核实并续传</button>
          </li>
        })}</ul>
        {(page.after || history.length > 0) && <nav aria-label="待续传翻页">
          <button type="button" className={styles.button} disabled={!history.length || !!selected}
            onClick={() => navigate(history.slice(0, -1))}>上一页</button>
          <span>第 {history.length + 1} 页</span>
          <button type="button" className={styles.button} disabled={!page.after || !!selected}
            onClick={() => { if (page.after) navigate([...history, page.after]) }}>下一页</button>
        </nav>}
      </>}
    <Dialog open={!!selected} title="核实并续传" onClose={close}
      returnFocusTo={selection?.trigger} getFallbackFocusTarget={() => refresh.current} footer={<>
      <button type="button" className={styles.button} onClick={close}>取消</button>
      <button type="button" className={styles.confirm} onClick={resume}
        disabled={sending || offline || !selected || (selected.largeCount > 0 && !consent)}>确认续传</button>
    </>}>
      {selected && <>
        <Summary item={selected} />
        <p>本次仅处理所选版本。如果上次已收到，系统会核对回执。未收到的内容会继续上传，不会覆盖新稿。</p>
        {selected.largeCount > 0 && <label className={styles.consent}>
          <input type="checkbox" checked={consent} disabled={sending || offline}
            onChange={event => setConsent(event.target.checked)} />
          我同意重新传输这 {selected.largeCount} 份大文件。
        </label>}
        {offline && <p role="alert">当前离线，请联网后重试。</p>}
        {sending && <p role="status">正在核实并续传…</p>}
      </>}
    </Dialog>
  </section>
}
