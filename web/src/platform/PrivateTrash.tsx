import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { matchesTrashHolds, type TrashHold, type TrashHolds } from '../../../contracts/trash-holds.ts'
import { matchesTrashPreview, type TrashPreview } from '../../../contracts/trash-preview.ts'
import type { TrashEntry } from '../../../contracts/trash.ts'
import type { TrashPurgeRequest } from '../../../contracts/trash-purge.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { PERMANENT_PURGE_BOUNDARY_NOTICE, PERMANENT_PURGE_CONFIRM_LABEL } from '../views/recovery/recovery-state.ts'
import type { TrashPort } from './trash-client.ts'
import styles from './private-trash.module.css'

type Props = {
  port: TrashPort
  signal: AbortSignal
  active: boolean
  offline: boolean
  onLock: () => void
  onChange: () => void
}
type Kind = 'trash' | 'record' | 'source'
type Page = Awaited<ReturnType<TrashPort['list']>>
type Action = { label: string } & ({ preview: TrashPreview } | { entry: TrashEntry })
type Review = {
  label: string, entry: TrashEntry, preview: TrashHolds, trigger: HTMLButtonElement,
  step: 'impact' | 'confirm' | 'checked',
}
type Attempt = (Action | { label: string, entry: TrashEntry, purge: TrashPurgeRequest }) & { key: string }
const labels = { trash: '已回收', record: '记录', source: '来源' }
const refused = new Set(['STALE_PREVIEW', 'NOT_FOUND', 'INVALID_INPUT', 'OPERATION_REUSED', 'FORBIDDEN'])

function errorCode(error: unknown) {
  if (error && typeof error === 'object') {
    if ('status' in error && error.status === 401) return 'SESSION_EXPIRED'
    if ('code' in error && typeof error.code === 'string') return error.code
  }
  return error instanceof Error ? error.message : typeof error === 'string' ? error : ''
}

function blocked({ counts }: TrashPreview) {
  return !!(counts.activeRecords || counts.activeWorkflows || counts.pendingFiles || counts.activeRetellings)
}

function Impact({ counts: c }: TrashPreview) {
  return <>
    <p>共 {c.versions} 个版本，关联 {c.folders} 个目录、{c.files} 份文件和 {c.snapshots} 份快照。</p>
    <p>当前引用涉及 {c.activeRecords} 条记录和 {c.activeWorkflows} 个流程。
      历史引用涉及 {c.historicalRecords} 项记录或复核决定和 {c.historicalWorkflows} 个流程。</p>
    {!!(c.activeRecords || c.activeWorkflows) && <p role="alert">请先处理当前引用，再查看影响。</p>}
    {!!c.activeRetellings && <p role="alert">另有 {c.activeRetellings} 份文字整理自这份原文。请先处理这些文字。</p>}
    {!!c.retiredRetellings && <p>回收站中有 {c.retiredRetellings} 份整理文字。恢复时请先恢复原文。</p>}
    {!!c.pendingFiles && <p role="alert">还有 {c.pendingFiles} 份文件待上传，请先完成同步。</p>}
  </>
}

const reasons: Record<TrashHold, string> = {
  ACTIVE_REFERENCE: '当前记录或流程仍在引用',
  HISTORY: '历史版本或证据仍在引用',
  EXPORT_SNAPSHOT: '导出快照仍在引用',
  UPLOAD_INCOMPLETE: '文件尚未上传完成',
  FOLDER: '仍归属于目录',
  SHARED_REVISION_GROUP: '与其他记录在同一次操作中修订',
  ACTIVE_RUN: '实验仍在运行',
}

function Protection({ entry, port, signal, expire, id }: Pick<Props, 'port' | 'signal'> & {
  entry: TrashEntry, expire: RefObject<() => void>, id: string
}) {
  const [result, setResult] = useState<TrashHolds | 'failed'>()
  useLayoutEffect(() => {
    const task = new AbortController()
    async function read() {
      try {
        const data = await port.holds(entry, task.signal)
        if (task.signal.aborted || signal.aborted) return
        if (!matchesTrashHolds(entry, data)) throw new Error('INVALID_RESPONSE')
        setResult(data)
      } catch (error) {
        if (task.signal.aborted || signal.aborted) return
        if (['SESSION_EXPIRED', 'STALE_SESSION'].includes(errorCode(error))) expire.current()
        else setResult('failed')
      }
    }
    void read()
    return () => task.abort()
  }, [entry, port, signal, expire])

  return <div id={id} className={styles.protection}>
    {result === 'failed' ? <p role="alert">暂时无法核实保护原因，请刷新列表后重试。</p> :
      <div role="status" aria-atomic="true">
        {result ? <>
          <strong>共 {result.counts.versions} 个版本，{result.counts.files} 份文件。</strong>
          {result.holds.length ? <ul>{result.holds.map(hold => <li key={hold}>{reasons[hold]}</li>)}</ul>
            : <p>当前未发现保护原因。</p>}
        </> : '正在核实保护原因…'}
      </div>}
    <small>仅供查看，不能永久删除。已有备份和导出文件不受影响。</small>
  </div>
}

export function PrivateTrash(props: Props) {
  const { port, signal } = props
  const [binding, setBinding] = useState({ port, signal, generation: 0 })
  if (port !== binding.port || signal !== binding.signal) {
    setBinding({ port, signal, generation: binding.generation + 1 })
    return null
  }
  return <Panel key={binding.generation} {...props} />
}

function Panel({ port, signal, active, offline, onLock, onChange }: Props) {
  // Only a confirmed attempt can survive leaving this panel. Never auto-submit it.
  const [attempt, setAttempt] = useState<Attempt>()
  const [locked, setLocked] = useState(signal.aborted)
  function lock() {
    setLocked(true)
    setAttempt(undefined)
  }
  useLayoutEffect(() => {
    signal.addEventListener('abort', lock, { once: true })
    if (signal.aborted) lock()
    return () => signal.removeEventListener('abort', lock)
  }, [signal])

  if (!active) return null
  if (locked || signal.aborted) return <p role="alert">当前登录已失效，请重新登录。</p>
  if (offline) return <p role="status">当前离线，请联网后管理回收站。{attempt && '上次操作尚未确认。'}</p>
  return <Online port={port} signal={signal} attempt={attempt} setAttempt={setAttempt}
    onLock={() => { lock(); onLock() }} onChange={onChange} />
}

function Online({ port, signal, attempt, setAttempt, onLock, onChange }: Pick<Props, 'port' | 'signal' | 'onLock' | 'onChange'> & {
  attempt: Attempt | undefined, setAttempt: (attempt: Attempt | undefined) => void
}) {
  const [view, setView] = useState<{ kind: Kind, cursors: string[] }>({ kind: 'trash', cursors: [] })
  const { kind, cursors } = view
  const [page, setPage] = useState<Page>()
  const [inspected, setInspected] = useState<TrashEntry>()
  const protectionId = useId()
  const [action, setAction] = useState<Action>()
  const [review, setReview] = useState<Review>()
  const cancelPurge = useRef<HTMLButtonElement>(null)
  const acknowledge = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (review?.step === 'confirm') acknowledge.current?.focus()
    if (review?.step === 'impact') cancelPurge.current?.focus()
  }, [review?.step])
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const current = useRef<AbortController | null>(null)
  const focus = useRef<HTMLButtonElement>(null)
  const expire = useRef(onLock)
  useLayoutEffect(() => { expire.current = onLock })
  useLayoutEffect(() => () => current.current?.abort(), [])

  useLayoutEffect(() => {
    setPage(undefined)
    setReview(undefined)
    setInspected(undefined)
    if (attempt) return
    const task = new AbortController()
    async function load() {
      setBusy(true)
      try {
        const result = await port.list(kind, cursors.at(-1) ?? null, task.signal)
        if (task.signal.aborted || signal.aborted) return
        if (result.nextCursor !== null && cursors.includes(result.nextCursor)) throw new Error('INVALID_CURSOR')
        setPage(result)
      } catch (error) {
        if (task.signal.aborted || signal.aborted) return
        if (['SESSION_EXPIRED', 'STALE_SESSION'].includes(errorCode(error))) expire.current()
        else setProblem('暂时无法读取列表，请刷新重试。')
      } finally {
        if (!task.signal.aborted) setBusy(false)
      }
    }
    void load()
    return () => task.abort()
  }, [attempt, cursors, kind, port, signal])

  function navigate(next: Kind, history: string[] = []) {
    setProblem('')
    setNotice('')
    setView({ kind: next, cursors: history })
  }

  async function run(input: Attempt | Page['items'][number], trigger?: HTMLButtonElement) {
    if (current.current || busy || signal.aborted) return
    const task = new AbortController()
    current.current = task
    setBusy(true)
    setProblem('')
    setNotice('')
    setAction(undefined)
    setReview(undefined)
    try {
      if (!('key' in input)) {
        if (input.entry) {
          const { entry, label } = input
          if (!trigger || entry.target.kind !== 'record' || !port.previewPurge || !port.purgeRecord) return
          setInspected(undefined)
          const preview = await port.previewPurge(entry, task.signal)
          if (task.signal.aborted || signal.aborted) return
          if (!matchesTrashHolds(entry, preview)) throw new Error('INVALID_PREVIEW')
          setReview({ entry, label, preview, trigger, step: 'impact' })
          return
        }
        const preview = await port.preview(input.target, task.signal)
        if (task.signal.aborted || signal.aborted) return
        if (!matchesTrashPreview(input.target, preview)) throw new Error('INVALID_PREVIEW')
        setAction({ label: input.label, preview })
        return
      }
      setAttempt(input)
      if ('purge' in input) {
        if (!port.purgeRecord) throw new Error('PURGE_UNAVAILABLE')
        await port.purgeRecord(input.entry, input.purge, input.key, task.signal)
      } else if ('entry' in input) await port.restore(input.entry, input.key, task.signal)
      else await port.move(input.preview, input.key, task.signal)
      if (task.signal.aborted || signal.aborted) return
      setAttempt(undefined)
      setView({ kind, cursors: [] })
      setNotice('purge' in input ? '已永久清除这条记录。' + PERMANENT_PURGE_BOUNDARY_NOTICE
        : 'entry' in input ? '已还原。' : '已移入回收站。')
      onChange()
    } catch (error) {
      if (task.signal.aborted || signal.aborted) return
      const code = errorCode(error)
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') return expire.current()
      if (refused.has(code)) {
        setAttempt(undefined)
        setView({ kind, cursors: [] })
        const restoringText = 'entry' in input && !('purge' in input) && input.entry.target.kind === 'source'
        setProblem(code === 'STALE_PREVIEW' && restoringText ? '暂时无法还原来源。如有整理自的原文，请先还原原文。' :
          code === 'STALE_PREVIEW' ? '影响已变化或实验仍在运行，请核实后重新查看影响。' : '此项暂不可操作，请核实最新列表。')
      } else if (!('key' in input)) setProblem('无法核实影响，请重新查看。')
    } finally {
      if (!task.signal.aborted) {
        current.current = null
        setBusy(false)
      }
    }
  }

  function confirmPurge() {
    if (!review || review.step !== 'checked' || attempt || action || !port.purgeRecord) return
    const { entry, label, preview } = review
    if (kind !== 'trash' || !page?.items.some(item => item.entry === entry && item.label === label) ||
        entry.target.kind !== 'record' || !matchesTrashHolds(entry, preview) || preview.holds.length) {
      setReview(undefined)
      setProblem('无法核实这条记录的清除影响，请刷新后再核对。')
      return
    }
    if (!globalThis.crypto?.randomUUID) {
      setReview(undefined)
      setProblem('请使用安全连接打开页面，再确认操作。')
      return
    }
    const purge: TrashPurgeRequest = { preview, confirmPermanent: true, acknowledgeCopies: true }
    void run({ label, entry, purge, key: crypto.randomUUID() })
  }

  function confirm() {
    if (!action || attempt || review || ('preview' in action && blocked(action.preview))) return
    if (!globalThis.crypto?.randomUUID) {
      setAction(undefined)
      setProblem('请使用安全连接打开页面，再确认操作。')
      return
    }
    void run({ ...action, key: crypto.randomUUID() })
  }

  return <section aria-label="回收站" className={styles.panel}>
    <h2>回收站</h2>
    <p>仅管理当前账号已同步的记录和来源。移入后会从日常列表隐藏，历史版本和原件仍保留。永久清除前可以还原。</p>
    {attempt ? <div className={styles.retry}>
      <strong><bdi>{attempt.label}</bdi></strong>
      {!busy && <>
        <p role="alert">上次操作结果未确认。请重试同一次请求，核实服务器回执。</p>
        {'purge' in attempt && <p>原请求会永久清除这条记录的全部版本，无法撤销。{PERMANENT_PURGE_BOUNDARY_NOTICE}</p>}
        <button type="button" onClick={() => void run(attempt)}>
          {'purge' in attempt ? '重试原永久清除请求' : 'entry' in attempt ? '重试还原' : '重试移入'}
        </button>
      </>}
    </div> : <div className={styles.row}>
      {(['trash', 'record', 'source'] as const).map(item => <button type="button" key={item}
        disabled={busy} aria-pressed={kind === item} onClick={() => navigate(item)}>{labels[item]}</button>)}
      <button type="button" ref={focus} disabled={busy} onClick={() => navigate(kind)}>刷新</button>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {problem && <p role="alert">{problem}</p>}
    {busy && <div className={styles.row}>
      <span role="status">{attempt ? '正在等待回执…' : '正在读取…'}</span>
      {(attempt || page) && <button type="button" onClick={() => {
        current.current?.abort()
        current.current = null
        setBusy(false)
      }}>停止等待</button>}
    </div>}
    {page && !attempt && <>
      {!page.items.length && <p role="status">{kind === 'trash' ? '回收站为空。' : '暂无已同步的' + labels[kind] + '。'}</p>}
      <ul className={styles.list}>{page.items.map((item, index) => {
        const { label, target, entry } = item
        const expanded = kind === 'trash' && !!entry && entry === inspected
        const labelId = protectionId + '-' + index
        return <li className={styles.row} key={entry?.trashId ?? target.id}>
          <div><strong id={labelId}><bdi>{label}</bdi></strong>
            <small>{labels[target.kind]} · 版本 {target.version}
              {entry && <time dateTime={entry.deletedAt}> · {new Date(entry.deletedAt).toLocaleString('zh-CN')} 移入</time>}
            </small>
          </div>
          {kind === 'trash' && entry && <button type="button" disabled={busy || !!review} aria-expanded={expanded}
            aria-controls={expanded ? protectionId : undefined} aria-describedby={labelId}
            onClick={() => setInspected(expanded ? undefined : entry)}>
            {expanded ? '收起保护原因' : '查看保护原因'}
          </button>}
          <button type="button" disabled={busy || !!review || (kind === 'trash') !== !!entry}
            onClick={() => {
              if (entry) {
                setInspected(undefined)
                setAction({ label, entry })
              } else void run(item)
            }}>{entry ? '还原' : '查看影响'}</button>
          {kind === 'trash' && entry?.target.kind === 'record' && port.previewPurge && port.purgeRecord &&
            <button type="button" aria-describedby={labelId} disabled={busy || !!action || !!review}
              onClick={event => void run(item, event.currentTarget)}>核对清除影响</button>}
          {expanded && <Protection entry={entry} port={port} signal={signal} expire={expire} id={protectionId} />}
        </li>
      })}</ul>
      <div className={styles.row}>
        <button type="button" disabled={busy || !cursors.length} onClick={() => navigate(kind, cursors.slice(0, -1))}>上一页</button>
        <span>第 {cursors.length + 1} 页</span>
        <button type="button" disabled={busy || !page.nextCursor}
          onClick={() => page.nextCursor && navigate(kind, [...cursors, page.nextCursor])}>下一页</button>
      </div>
    </>}
    <Dialog open={!!action} title={action && 'entry' in action ? '还原此项？' : '移入回收站的影响'}
      onClose={() => setAction(undefined)} getFallbackFocusTarget={() => focus.current}
      footer={action && <>
        <button type="button" onClick={() => setAction(undefined)}>取消</button>
        {('entry' in action || !blocked(action.preview)) &&
          <button type="button" className={styles.primary} onClick={confirm}>{'entry' in action ? '确认还原' : '确认移入回收站'}</button>}
      </>}>
      {action && <>
        <strong><bdi>{action.label}</bdi></strong>
        <small>版本 {('entry' in action ? action.entry : action.preview).target.version}</small>
        {'entry' in action ? <p>还原后，此项会重新出现在{labels[action.entry.target.kind]}列表中。</p>
          : <><Impact {...action.preview} /><p>移入后，历史版本和原件仍会保留。</p></>}
      </>}
    </Dialog>
    {port.previewPurge && port.purgeRecord && <Dialog open={!!review}
      title={review?.step === 'impact' ? '核对永久清除影响（1 / 2）' : '最终确认永久清除（2 / 2）'}
      initialFocusRef={cancelPurge} returnFocusTo={review?.trigger}
      getFallbackFocusTarget={() => focus.current} onClose={() => setReview(undefined)}
      footer={review && <>
        <button type="button" ref={cancelPurge} onClick={() => setReview(undefined)}>取消</button>
        {review.step === 'impact'
          ? !review.preview.holds.length && <button type="button"
            onClick={() => setReview({ ...review, step: 'confirm' })}>继续核对</button>
          : <>
            <button type="button" onClick={() => setReview({ ...review, step: 'impact' })}>返回核对</button>
            <button type="button" disabled={review.step !== 'checked' || busy}
              onClick={confirmPurge}>确认永久清除</button>
          </>}
      </>}>
      {review && <>
        <strong><bdi>{review.label}</bdi></strong>
        <small>记录 · 第 {review.entry.target.version} 版 · {new Date(review.entry.deletedAt).toLocaleString('zh-CN')} 移入</small>
        {review.preview.holds.length ? <>
          <p role="alert">这条记录仍受保护，无法永久清除。</p>
          <ul>{review.preview.holds.map(hold => <li key={hold}>{reasons[hold]}</li>)}</ul>
        </> : <>
          <p role="alert">将永久清除这条记录的全部 {review.preview.counts.versions} 个版本，无法从回收站还原。</p>
          <p>保留关联来源及原件。{PERMANENT_PURGE_BOUNDARY_NOTICE}</p>
          {review.step !== 'impact' && <label className={styles.row}>
            <input type="checkbox" ref={acknowledge} checked={review.step === 'checked'}
              onChange={event => setReview({ ...review, step: event.target.checked ? 'checked' : 'confirm' })} />
            {PERMANENT_PURGE_CONFIRM_LABEL}
          </label>}
        </>}
      </>}
    </Dialog>}
  </section>
}
