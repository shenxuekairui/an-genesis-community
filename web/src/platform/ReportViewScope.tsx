import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { StoredView } from '../../../contracts/structured-views.ts'
import { chips } from '../features/search/criteria.ts'
import { RECORD_KIND_LABELS } from '../views/library/library-state.ts'
import type { RecordChoice } from './record-picker-port.ts'
import type { ReportViewScope } from './report-view-scope.ts'
import styles from './report-view-scope.module.css'

type Props = {
  port: ReportViewScope
  active: boolean
  signal: AbortSignal
  disabled: boolean
  onChoose: (view: StoredView, rows: RecordChoice[]) => void
}
type Stage =
  | { kind: 'listing' }
  | { kind: 'list', views: StoredView[] }
  | { kind: 'resolving', view: StoredView }
  | { kind: 'review', view: StoredView, rows: RecordChoice[] }
  | { kind: 'error', message: string }

const kinds: Readonly<Record<string, string>> = RECORD_KIND_LABELS
const modified = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const tooLarge = '匹配记录超过 100 条。请在实验库缩小视图范围，或手动选择记录。'
const stale = '视图或记录已变更、合并或移除。请重新读取视图并核对。'

function problem(error: unknown) {
  const { code, status } = (error ?? {}) as { code?: string, status?: number }
  if (code === 'VIEW_TOO_LARGE') return tooLarge
  if (code === 'STALE_VIEW' || status === 404) return stale
  if (status === 401 || code === 'STALE_SESSION' || code === 'SESSION_EXPIRED') return '会话已失效，请重新登录。'
  if (status === 403 || code === 'FORBIDDEN') return '当前账号无法读取此视图，请检查访问权限。'
  return '暂时无法读取智能视图，请检查连接后重试。'
}

function Description({ view, id }: { view: StoredView, id?: string }) {
  const { label, pinned, criteria, mode } = view.settings
  const conditions = chips(criteria).map(c => c.label)
  if (criteria.field) conditions.push(mode === 'original' ? '含原值和争议' : '仅已确认值')
  return <span className={styles.description} id={id}>
    <span><strong dir="auto">{label}</strong> <small>{pinned && '已固定 · '}第 {view.version} 版</small></span>
    <small dir="auto">{conditions.join(' · ') || '全部记录'}</small>
  </span>
}

function Summary({ row }: { row: RecordChoice }) {
  const text = Array.from(row.body.slice(0, 200).trim())
  const time = new Date(row.modifiedAt)
  return <li>
    <strong dir="auto">{text.slice(0, 90).join('') || '无正文'}{text.length > 90 && '…'}</strong>
    <small>{kinds[row.kind] ?? '记录'} · 第 {row.version} 版
      {Number.isFinite(time.getTime()) && ' · ' + modified.format(time)}</small>
  </li>
}

// Remount before a different session can paint the prior menu or results.
// Leaving the desk also discards the proposed selection, even when hidden
// navigation retains the parent and its already confirmed record choices.
export function ReportViewScopePicker(props: Props) {
  const { port, signal, active } = props
  const [owner, setOwner] = useState({ port, signal, key: 0 })
  if (owner.port !== port || owner.signal !== signal) {
    setOwner({ port, signal, key: owner.key + 1 })
    return null
  }
  if (!active || signal.aborted) return null
  return <Picker key={owner.key} {...props} />
}

function Picker({ port, signal, disabled, onChoose }: Props) {
  const panel = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [stage, setStage] = useState<Stage>()
  const [locked, setLocked] = useState(false)

  useLayoutEffect(() => {
    const close = () => {
      pending.current?.abort()
      setStage(undefined)
      setLocked(true)
    }
    signal.addEventListener('abort', close, { once: true })
    return () => {
      signal.removeEventListener('abort', close)
      pending.current?.abort()
    }
  }, [signal])

  useLayoutEffect(() => {
    if (disabled) {
      pending.current?.abort()
      pending.current = null
      setStage(undefined)
    }
  }, [disabled])

  function dismiss() {
    pending.current?.abort()
    pending.current = null
    setStage(undefined)
    trigger.current?.focus()
  }

  async function load(view?: StoredView) {
    if (disabled || signal.aborted || pending.current) return
    const task = new AbortController()
    pending.current = task
    trigger.current?.focus({ preventScroll: true })
    const life = AbortSignal.any([signal, task.signal])
    setStage(view ? { kind: 'resolving', view } : { kind: 'listing' })
    try {
      if (!view) {
        const views = await port.list(life)
        if (!life.aborted) setStage({ kind: 'list', views: views.filter(v => !v.removed) })
        return
      }
      const rows = await port.resolve(view, life)
      if (life.aborted) return
      if (rows.length > 100) setStage({ kind: 'error', message: tooLarge })
      else if (rows.some(row => row.merged) || new Set(rows.map(row => row.id)).size !== rows.length) {
        setStage({ kind: 'error', message: stale })
      } else setStage({ kind: 'review', view, rows })
    } catch (error) {
      if (!life.aborted) setStage({ kind: 'error', message: problem(error) })
    } finally {
      if (pending.current === task) pending.current = null
    }
  }

  if (locked || signal.aborted) return null
  const open = !!stage && !disabled
  return <div className={styles.scope} onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.stopPropagation()
      dismiss()
    }
  }}>
    <button type="button" ref={trigger} disabled={disabled} aria-expanded={open} aria-controls={open ? panel : undefined}
      onClick={() => open ? dismiss() : void load()}>按智能视图选择</button>
    {open && stage && <section className={styles.panel} id={panel} aria-label="智能视图选区">
      {stage.kind === 'listing' && <p role="status">正在读取智能视图…</p>}
      {stage.kind === 'list' && (stage.views.length ? <>
        <p>选择视图后可先核对记录，确认后才会替换当前选区。</p>
        <ul className={styles.views} aria-label="已保存的智能视图">
          {stage.views.map((view, index) => <li key={view.id}>
            <button type="button" onClick={() => void load(view)} aria-label={'核对视图 ' + view.settings.label}
              aria-describedby={panel + '-' + index}>
              <Description view={view} id={panel + '-' + index} />
            </button>
          </li>)}
        </ul>
      </> : <p role="status">还没有智能视图。可在实验库保存查询条件后重新读取。</p>)}
      {stage.kind === 'error' && <p role="alert">{stage.message}</p>}
      {(stage.kind === 'resolving' || stage.kind === 'review') && <Description view={stage.view} />}
      {stage.kind === 'resolving' && <p role="status">正在核对匹配记录…</p>}
      {stage.kind === 'review' && (stage.rows.length ? <>
        <p role="status">共 {stage.rows.length} 条记录。确认后将按下列顺序替换当前选区。</p>
        <ol className={styles.rows} aria-label="待选记录" tabIndex={0}>
          {stage.rows.map(row => <Summary key={row.id} row={row} />)}
        </ol>
      </> : <p role="status">该视图没有匹配记录，当前选区未变。</p>)}
      <div className={styles.actions}>
        {(stage.kind === 'error' || stage.kind === 'list' || stage.kind === 'review') &&
          <button type="button" onClick={() => void load()}>{stage.kind === 'review' ? '重选视图' : '重新读取视图'}</button>}
        <button type="button" onClick={dismiss}>取消选择</button>
        {stage.kind === 'review' && stage.rows.length > 0 &&
          <button type="button" className={styles.confirm} onClick={() => {
            if (pending.current || signal.aborted || disabled) return
            dismiss()
            onChoose(stage.view, stage.rows)
          }}>确认替换选区</button>}
      </div>
    </section>}
  </div>
}
