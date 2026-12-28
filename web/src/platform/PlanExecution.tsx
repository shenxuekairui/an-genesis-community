import { useLayoutEffect, useRef, useState } from 'react'
import type { ExecutePlansReceipt } from '../../../contracts/execute-plans.ts'
import type { FieldValue } from '../../../contracts/field-value.ts'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { recordName } from './PlanFields.tsx'
import type { PlanClient, PlanView } from './plan-client.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './plan-desk.module.css'

type Attempt = ReturnType<PlanClient['prepareExecution']>
type Props = {
  client: PlanClient
  selected: readonly RecordDetail[]
  disabled: boolean
  lockSelection: (locked: boolean) => void
  onCancel: () => void
  onExpired: () => void
  onRejected: (stale: boolean) => void
  onReceipt: (receipt: ExecutePlansReceipt) => void
}

export function canExecute(row: RecordDetail) {
  return row.kind === 'plan' && row.execution === 'planned' && !row.runId && !row.mergedInto && !row.mergedIds.length
}

const statuses = { confirmed: '已确认', pending: '待确认', disputed: '有争议', rejected: '已拒绝', superseded: '已替代' }
function plannedValue(value: FieldValue['value'], field: FieldVersion): string {
  if (!value) return '未填写'
  switch (value.kind) {
    case 'quantity': return value.raw + ' ' + value.unit
    case 'multiple': return value.raw.join('、')
    case 'reference': return value.raw.id + ' · 第 ' + value.raw.version + ' 版'
    case 'table': {
      const { input } = field.definition
      const columns = input.kind === 'table' ? input.columns : []
      return value.rows.map((row, index) => '第 ' + (index + 1) + ' 行 · ' + row.map(cell => {
        const label = columns.find(column => column.key === cell.key)?.label ?? cell.key
        return label + ' ' + plannedValue(cell.value, field)
      }).join(' · ')).join('\n')
    }
    default: return value.raw
  }
}

function Summary({ view: { record, detail } }: { view: PlanView }) {
  const values = detail.definitions.flatMap((field, i) => {
    const entry = detail.bindings?.fields[i]?.entry
    return field.definition.role === 'planned' && entry?.role === 'planned' ? [{ field, entry }] : []
  })
  return <article className={styles.executionRow}>
    <strong>{recordName(record)} · 第 {record.version} 版</strong>
    <p className={styles.body}>{record.body || '未填写正文'}</p>
    {values.length ? values.map(({ field, entry }) => <div key={field.fieldVersionId}>
      <small>计划值 · {field.definition.label} · {entry.disputed ? '有争议' : statuses[entry.status]}</small>
      <span className={styles.body}>{plannedValue(entry.value, field)}</span>
    </div>) : <small>没有已填计划值</small>}
    <details><summary>核对标识</summary>
      <small>记录 {record.recordId}</small>
      <small>修订 {record.revisionId}</small>
    </details>
  </article>
}

export function PlanExecution({ client, selected, disabled, lockSelection, onCancel, onExpired, onRejected, onReceipt }: Props) {
  const [review, setReview] = useState<PlanView[]>()
  const [state, setState] = useState<'ended' | 'running'>('ended')
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState<Attempt>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const active = useRef<AbortController | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => () => active.current?.abort(), [])
  useLayoutEffect(() => { if (review) heading.current?.focus() }, [review])

  function expired(error: unknown) {
    const code = error instanceof SessionRequestError ? error.code : error instanceof Error ? error.message : ''
    return code === 'STALE_SESSION' || code === 'SESSION_EXPIRED'
  }

  function reset() {
    active.current?.abort()
    active.current = null
    setBusy(false)
    setReview(undefined)
    setProblem('')
    setConfirmed(false)
    lockSelection(false)
  }

  async function inspect() {
    if (disabled || active.current || pending || review || !selected.length || selected.length > 20) return
    const controller = new AbortController()
    active.current = controller
    const signal = AbortSignal.any([controller.signal, client.lifetime])
    lockSelection(true)
    setProblem('')
    setBusy(true)
    try {
      const views: PlanView[] = []
      for (let i = 0; i < selected.length; i += 4) {
        views.push(...await Promise.all(selected.slice(i, i + 4).map(row => client.view(row, signal))))
        signal.throwIfAborted()
      }
      setReview(views)
    } catch (error) {
      if (signal.aborted) return
      if (expired(error)) return onExpired()
      lockSelection(false)
      setProblem('未能读取全部所选版本。请重试，或取消选择后刷新列表。')
    } finally {
      if (active.current === controller) {
        active.current = null
        if (!signal.aborted) setBusy(false)
      }
    }
  }

  async function send() {
    if (disabled || active.current || !review || !confirmed || client.lifetime.aborted) return
    let attempt: Attempt
    try {
      // The list owns the issued records. A view contains a different copy and cannot authorize execution.
      attempt = pending ?? client.prepareExecution(selected, state, true)
    } catch (error) {
      if (expired(error)) return onExpired()
      onRejected(false)
      return
    }
    const controller = new AbortController()
    active.current = controller
    const signal = AbortSignal.any([controller.signal, client.lifetime])
    setPending(attempt)
    setBusy(true)
    setProblem('')
    try {
      const receipt = await attempt.send(signal)
      if (!signal.aborted) onReceipt(receipt)
    } catch (error) {
      if (signal.aborted) return
      if (expired(error)) return onExpired()
      // The route checks the original receipt under the account lock before
      // testing version pins. A denied session alone cannot settle a replay.
      if (error instanceof SessionRequestError && error.written === false &&
          (!pending || (error.status === 409 && error.code === 'STALE_PREVIEW'))) {
        onRejected(error.code === 'STALE_PREVIEW' || error.code === 'VERSION_CONFLICT')
      } else {
        setProblem('尚未核实首次提交结果。请保留本页，联网后重试原提交，避免重复登记。')
      }
    } finally {
      if (active.current === controller) {
        active.current = null
        if (!signal.aborted) setBusy(false)
      }
    }
  }

  function stopWaiting() {
    if (!pending || !active.current) return
    active.current.abort()
    active.current = null
    setBusy(false)
    setProblem('已停止等待。原提交可能已生效，请重试原提交核对结果。')
  }

  return <section className={styles.card} aria-label="计划转执行">
    <h3 tabIndex={-1} ref={heading}>计划转执行</h3>
    <p>已选 {selected.length} 项，确认后将新增 {selected.length} 次运行。每份计划生成一个执行版本。</p>
    <p>原计划值保持不变，不计为实测值。请在「运行与测量」登记实际读数。</p>
    {problem && <p role="alert">{problem}</p>}
    {busy && <p role="status">{pending ? '正在提交，请勿关闭或刷新页面。' : '正在读取所选版本…'}</p>}
    {!review ? <>
      <ol className={styles.selected}>{selected.map(row =>
        <li key={row.recordId}>{recordName(row)} · 第 {row.version} 版</li>)}</ol>
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={disabled || busy} onClick={inspect}>复核所选计划</button>
        <button type="button" onClick={() => { reset(); onCancel() }}>取消选择</button>
      </div>
    </> : <>
      {review.map(view => <Summary key={view.record.recordId} view={view} />)}
      <label>执行状态<select value={state} disabled={disabled || !!pending} onChange={e => {
        if (disabled || pending) return
        setState(e.currentTarget.value === 'running' ? 'running' : 'ended')
        setConfirmed(false)
      }}>
        <option value="ended">已结束</option>
        <option value="running">进行中</option>
      </select></label>
      <label className={styles.check}><input type="checkbox" checked={confirmed} disabled={disabled || !!pending}
        onChange={e => setConfirmed(e.currentTarget.checked)} />确认所选计划已实际执行</label>
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={disabled || busy || !confirmed} onClick={send}>
          {pending ? busy ? '正在提交…' : '重试原提交' : '提交计划执行'}</button>
        {pending ? busy && <button type="button" onClick={stopWaiting}>停止等待</button> :
          <button type="button" onClick={reset}>返回选择</button>}
      </div>
    </>}
  </section>
}

export function ExecutionResult({ receipt, selected }: { receipt: ExecutePlansReceipt, selected: readonly RecordDetail[] }) {
  const title = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { title.current?.focus() }, [])
  return <section aria-label="执行回执" className={styles.card}>
    <h3 tabIndex={-1} ref={title}>已转执行</h3>
    <p role="status">新增 {receipt.addedRuns} 次运行 · {receipt.state === 'ended' ? '已结束' : '进行中'}</p>
    {receipt.rows.map(row => {
      const original = selected.find(plan => plan.recordId === row.recordId)!
      return <article className={styles.executionRow} key={row.recordId}>
        <strong>{recordName(original)}</strong>
        <p>计划第 {original.version} 版 → 执行第 {row.version} 版</p>
        <small>记录 {row.recordId}</small>
        <small>修订 {row.revisionId}</small>
        <small>运行 {row.runId}</small>
      </article>
    })}
  </section>
}
