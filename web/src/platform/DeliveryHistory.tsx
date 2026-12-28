import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type SyntheticEvent } from 'react'
import type { openDeviceDrafts } from './device-drafts.ts'
import { grantDenied } from './delivery-grant.ts'
import { readDeliveryWindow, type DeliveryFilter, type DeliveryStatus } from './delivery-history.ts'
import { currentBodyEdit } from './body-edits.ts'
import { ConfirmedHistory } from './ConfirmedHistory.tsx'
import { LocalDeliverySnapshot } from './LocalDeliverySnapshot.tsx'
import { ManualDelivery } from './ManualDelivery.tsx'
import type { Session } from '../../../contracts/core.ts'
import styles from './delivery-history.module.css'

type Props = {
  store: Awaited<ReturnType<typeof openDeviceDrafts>>, signal: AbortSignal,
  ids: string[], offline: boolean, onExpired: () => void, refresh: number, editRefresh?: number, paused?: boolean,
  onRead?: (page: { signal: AbortSignal, items: DeliveryStatus[] }) => void,
  retry?: { session: Session, disabled: boolean, onBusyChange: (busy: boolean) => void },
}
type Page = Awaited<ReturnType<typeof readWindow>>
type Query = Pick<Props, 'refresh' | 'offline'> & {
  before: string | null, filter: DeliveryFilter | 'edits', seen: ReadonlySet<string>,
}

// The original delivery can be confirmed while a later body change still
// needs attention. Inspect only one page of local journals on explicit request.
async function readWindow(store: Props['store'], query: Query, signal: AbortSignal, generation: string) {
  const { before, filter, seen } = query
  const page = await readDeliveryWindow(store, before, signal, filter === 'edits' ? 'all' : filter, seen)
  const edits = new Map<string, string>()
  let unverified = 0
  if (filter !== 'edits') return { ...page, edits, unverified }
  const labels = { conflict: '正文冲突，待手工合并', pending: '正文修改尚未确认', rejected: '正文修改被拒绝' }
  for (const item of page.items) {
    if (item.state === 'damaged') unverified++
    if (item.state !== 'confirmed') continue
    if (generationOf(store, signal) !== generation) throw new Error('STALE_SESSION')
    try {
      const change = await currentBodyEdit(store, item, signal)
      if (change && change.state !== 'confirmed') edits.set(item.operationId, labels[change.state])
    } catch (error) {
      // Only isolate a failed journal read on an already validated delivery
      // page. A revoked grant or changed owner retires the entire window.
      if (grantDenied(error) || generationOf(store, signal) !== generation ||
        !(error instanceof Error) || !['EDIT_UNAVAILABLE', 'INVALID_RESPONSE'].includes(error.message)) throw error
      unverified++
    }
  }
  return { ...page, edits, unverified, items: page.items.filter(row => edits.has(row.operationId)) }
}

function status(row: DeliveryStatus, offline: boolean) {
  switch (row.state) {
    case 'confirmed': return row.recordId ? '电脑端已确认' : '回执无法核实'
    case 'sending': return '发送中，等待确认'
    case 'waiting': return offline ? '等待联网核验' : '等待重试'
    case 'paused': return '已暂停，尚未确认'
    case 'damaged': return '发送记录无法核实'
  }
}

type Target = 'local' | 'desktop'
type ViewRecord = (row: DeliveryStatus, trigger: HTMLButtonElement, target: Target) => void

// Wake the control, never the sender. The manual preview still checks the
// original operation and version with the device before accepting a retry.
function useRetryDeadline(at: number | null) {
  const [, wake] = useReducer(n => n + 1, 0)
  useEffect(() => {
    if (at === null) return
    const deadline = at
    let timer: number
    function schedule() {
      const remaining = deadline - Date.now()
      if (remaining <= 0) wake()
      else timer = window.setTimeout(schedule, Math.min(remaining, 2_147_483_647))
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [at])
}

function Entry({ row, view, context, onConfirmed, onFailed, edit }: {
  row: DeliveryStatus, view: ViewRecord, context: Props, onConfirmed: (title: string) => void,
  onFailed: (title: string, reason: string) => void,
  edit: string | undefined,
}) {
  const { offline, ids, retry } = context
  const index = ids.indexOf(row.draftId)
  const title = (index < 0 ? '草稿未在列表中' : '草稿 ' + (index + 1)) + ' · 第 ' + row.version + ' 版'
  const confirmed = row.state === 'confirmed' && !!row.recordId
  const pending = row.state === 'waiting' || row.state === 'paused'
  const delayed = pending && row.notBefore > Date.now()
  const canRetry = !!retry && !offline && index >= 0 && pending
  useRetryDeadline(canRetry && delayed && !context.paused ? row.notBefore : null)
  return <li>
    <div className={styles.line}>
      <strong>{title}</strong>
      <span className={confirmed && !edit ? styles.confirmed : undefined}>{edit ?? status(row, offline)}</span>
    </div>
    {delayed && row.notBefore <= 8_640_000_000_000_000 &&
      <p>最早可重试时间为 {new Date(row.notBefore).toLocaleString('zh-CN')}。
        {canRetry && '到时可核对并重试。'}</p>}
    {confirmed && <label>记录号
      <textarea aria-label={title + '的记录号'} readOnly rows={2}
        value={row.recordId!} onFocus={event => event.currentTarget.select()} />
    </label>}
    {row.state !== 'damaged' && <div className={styles.actions}>
      <button type="button" aria-haspopup="dialog"
        onClick={event => view(row, event.currentTarget, 'local')}>查看本机版本</button>
      {retry && canRetry && !delayed &&
        <ManualDelivery draftId={row.draftId} index={index + 1} session={retry.session} onBusyChange={retry.onBusyChange}
          disabled={retry.disabled} paused={!!context.paused} store={context.store} signal={context.signal}
          retry={{ target: row, onConfirmed: () => onConfirmed(title), onFailed: reason => onFailed(title, reason) }}
          onExpired={context.onExpired} />}
      {confirmed && <button type="button" disabled={offline} aria-haspopup="dialog"
        onClick={event => view(row, event.currentTarget, 'desktop')}>查看电脑端记录</button>}
    </div>}
  </li>
}

function generationOf(store: Props['store'], signal: AbortSignal) {
  if (signal.aborted) return null
  try { return store.generation || null } catch { return null }
}

// Only a new store or lifetime can reopen history. A changed generation on
// the same handles revokes the entire list, including dialogs in portals.
export function DeliveryHistory({ store, signal, onExpired, ...props }: Props) {
  const generation = generationOf(store, signal)
  const [owner, setOwner] = useState({ store, signal, generation, serial: 0 })
  const notified = useRef(-1)
  const retire = useCallback(() => {
    setOwner(current => current === owner ? { ...current, generation: null } : current)
  }, [owner])
  useLayoutEffect(() => {
    if (owner.generation === null && !signal.aborted && notified.current !== owner.serial) {
      notified.current = owner.serial
      onExpired()
    }
  }, [owner, onExpired, signal])

  if (owner.store !== store || owner.signal !== signal) {
    setOwner({ store, signal, generation, serial: owner.serial + 1 })
    return null
  }
  if (owner.generation === null) return null
  if (owner.generation !== generation) {
    setOwner({ ...owner, generation: null })
    return null
  }
  return <HistoryWindow key={owner.serial} {...props} store={store} signal={signal}
    generation={owner.generation} onExpired={retire} />
}

function HistoryWindow(props: Props & { generation: string }) {
  const { store, signal, generation, offline, onExpired, refresh, paused, onRead } = props
  const [feedback, setFeedback] = useState<{ role: 'status' | 'alert', message: string }>()
  const notice = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => { if (feedback) notice.current?.focus() }, [feedback])
  const [query, setQuery] = useState<Query>(() => ({
    refresh, offline, before: null, filter: 'all', seen: new Set(),
  }))
  const [result, setResult] = useState<{ query: Query, page: Page | null }>()
  const [dirty, setDirty] = useState(false)
  // Keep just the last dialog mounted through close so it can restore focus.
  const [detail, setDetail] = useState<{
    target: Target, selection?: { row: DeliveryStatus, trigger: HTMLButtonElement },
  }>({ target: 'desktop' })
  const close = () => setDetail(current => ({ target: current.target }))
  const filterRef = useRef<HTMLSelectElement>(null)
  const current = useCallback(() => {
    if (generationOf(store, signal) === generation) return true
    onExpired()
    return false
  }, [store, signal, generation, onExpired])
  // A native grant can change between rendering a row and activating it.
  function guard(event: SyntheticEvent) {
    if (current()) return
    event.preventDefault()
    event.stopPropagation()
  }

  // WorkManager may have settled a row while the app was away. Read the
  // current window again without tearing down a detail or an unsent edit.
  // A dispatch owns its row until it settles, even across a foreground check.
  const refreshOnResume = useRef(false)
  useLayoutEffect(() => {
    if (paused) refreshOnResume.current = true
    else if (refreshOnResume.current && !props.retry?.disabled && !signal.aborted) {
      refreshOnResume.current = false
      setQuery(current => ({ ...current }))
    }
  }, [paused, props.retry?.disabled, signal])

  // Closing an editor opened via search can settle a pending change. Recheck
  // that filter in place, without resetting the delivery cursor or retry UI.
  const editRefresh = query.filter === 'edits' ? props.editRefresh : undefined
  useLayoutEffect(() => {
    if (!current()) return
    if (query.filter === 'edits') setResult(undefined)
    const controller = new AbortController()
    const cancel = () => {
      controller.abort()
      onExpired()
    }
    signal.addEventListener('abort', cancel, { once: true })
    async function read() {
      try {
        const page = await readWindow(store, query, controller.signal, generation)
        if (!controller.signal.aborted && current()) {
          setResult({ query, page })
          onRead?.({ signal, items: page.items })
        }
      } catch (error) {
        if (controller.signal.aborted) return
        if (grantDenied(error)) onExpired()
        else if (current()) setResult({ query, page: null })
      }
    }
    void read()
    return () => {
      signal.removeEventListener('abort', cancel)
      controller.abort()
    }
  }, [query, current, onExpired, store, signal, generation, editRefresh, onRead])

  // Cursor and response belong to a single opening of this account's library.
  if (query.refresh !== refresh || query.offline !== offline) {
    setFeedback(undefined)
    // The list cursor changes independently of a user's open, unsent merge.
    if (!dirty) close()
    setQuery({ refresh, offline, before: null, filter: query.filter, seen: new Set() })
    return null
  }
  if (signal.aborted) return null
  const page = result?.query === query ? result.page : undefined
  const load = (before: string | null, filter = query.filter) => {
    if (dirty) return
    setFeedback(undefined)
    close()
    setQuery({ ...query, before, filter, seen: before && page ? page.seen : new Set() })
  }
  const view: ViewRecord = (row, trigger, target) => {
    if (dirty || signal.aborted || !page?.items.includes(row) || row.state === 'damaged') return
    if (target === 'desktop' && (offline || row.state !== 'confirmed')) return
    setDetail({ target, selection: { row, trigger } })
  }
  const dialog = { store, signal, paused: !!paused, fallback: () => filterRef.current, onClose: () => {
    close()
    if (detail.target === 'desktop' && query.filter === 'edits') setQuery(current => ({ ...current }))
  }, onExpired }
  return <div className={styles.history} role="region" aria-label="发送记录" aria-busy={page === undefined}
    onClickCapture={guard} onChangeCapture={guard}>
    <h2>发送记录</h2>
    <p>{offline ? '待发版本将在联网并核验本账号授权后尝试发送。' : '每条状态只对应所列版本。'}</p>
    <label>筛选发送状态
      <select ref={filterRef} value={query.filter} onChange={event => {
        const filter = event.target.value
        if (filter === 'all' || filter === 'pending' || filter === 'confirmed' || filter === 'edits') {
          load(null, filter)
        }
      }}>
        <option value="all">全部</option>
        <option value="pending">未确认</option>
        <option value="confirmed">电脑端已确认的记录</option>
        <option value="edits">正文修改待处理</option>
      </select>
    </label>
    {query.filter === 'edits' && <p>原稿已送达。这里只列出本机仍待处理的正文修改，联网后可打开电脑端记录核对。</p>}
    {feedback && <p tabIndex={-1} ref={notice} role={feedback.role}>{feedback.message}</p>}
    {page === undefined && <p role="status">正在读取发送记录…</p>}
    {page === null && <p role="alert">暂时无法读取发送记录，请刷新后重试。</p>}
    {page && page.unverified > 0 && <p role="alert">本页有 {page.unverified} 条记录无法核实，正文修改未查全。</p>}
    {page && (page.items.length ? <>
      <p role="status">{query.before ? '更早的记录' : '最近的记录'} · 本页 {page.items.length} 条</p>
      <ol>{page.items.map(row => <Entry key={row.operationId} row={row} edit={page.edits.get(row.operationId)}
        view={view} context={props} onConfirmed={title => {
          load(null)
          setFeedback({ role: 'status', message: title + '已确认送达。' })
        }} onFailed={(title, reason) => {
          // A failed delivery can also extend the native backoff. Keep its
          // message outside the entry, which may disappear on refresh.
          setFeedback({ role: 'alert', message: title + ' · ' + reason })
          setQuery(current => ({ ...current }))
        }} />)}</ol>
    </> : !page.unverified && <p role="status">{page.scanned ? <><span>这 {page.scanned} 条记录中没有匹配项。</span>{page.next && '可继续查看更早的记录。'}</>
      : query.before ? '没有更早的记录。' : '暂无发送记录。'}</p>)}
    <div className={styles.actions}>
      {page && page.unverified > 0 && <button type="button" disabled={dirty || !!paused}
        onClick={() => setQuery(current => ({ ...current }))}>重试本页</button>}
      {(query.before || !page?.unverified) && <button type="button" disabled={page === undefined} onClick={() => load(null)}>
        {query.before ? '回到最新' : '刷新状态'}
      </button>}
      {page?.next && <button type="button" onClick={() => load(page.next)}>查看更早</button>}
    </div>
    {detail.target === 'local'
      ? <LocalDeliverySnapshot {...dialog} selection={detail.selection} />
      : <ConfirmedHistory {...dialog} offline={offline} dirty={dirty} onDirty={setDirty}
        row={detail.selection?.row} trigger={detail.selection?.trigger} />}
  </div>
}
