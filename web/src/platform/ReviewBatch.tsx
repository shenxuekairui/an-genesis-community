import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check } from '@sinclair/typebox/value'
import type { ModelSuggestion, ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { selectionKey } from '../../../contracts/model-preview.ts'
import { recordReceipt, type RecordReceipt } from '../../../contracts/records.ts'
import type { BatchAdoption } from '../../../contracts/review-adoption.ts'
import { matchesReviewFields, type ReviewFields } from '../../../contracts/review-fields.ts'
import { describeSource, prepareReview, roles } from '../views/review/review.ts'
import type { Receipt } from './ModelReceipts.tsx'
import type { ModelPort } from './model-requests.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './review-batch.module.css'

type Props = {
  item: Receipt, result: ModelSuggestions, models: Pick<ModelPort, 'fields' | 'adoptBatch' | 'undoAdoption'>
  signal: AbortSignal, active: boolean
  control: {
    blocked: ReadonlySet<string>, readOnly: boolean
    report: (ids: string[], state: 'writing' | 'accepted' | 'undoing' | 'undone' | undefined) => void
  }
}
type Field = ReviewFields['fields'][number]
type Candidate = { suggestion: ModelSuggestion, number: number }
type Mapping = Candidate & { field: Field }
type Batch = { rows: Mapping[], decision: BatchAdoption['decision'], target: RecordReceipt }
type Attempt = { batch: Batch, operation: string, undo?: RecordReceipt }
type History = { attempt: Attempt, receipt?: RecordReceipt, blocked?: string }

const destinations: Partial<Record<ModelSuggestion['role'], Field['role'][]>> = {
  operation: ['actual'], observation: ['observation'], result: ['result'],
  timepoint: ['actual', 'observation'], duration: ['actual'],
}

function Source({ row: { suggestion, number }, item }: { row: Candidate, item: Receipt }) {
  return <>
    <strong>建议 {number} · {roles[suggestion.role]}</strong>
    <pre>{suggestion.value}</pre>
    <small>建议理由　{suggestion.reason}</small>
    {suggestion.sourceRefs.map(ref => {
      const key = selectionKey(ref), loc = ref.locator
      const index = item.request.sourceRefs.findIndex(source => selectionKey(source) === key)
      return <small key={key}>材料 {index + 1} · {describeSource(ref)}
        {loc.kind === 'region' && <> · 左 {loc.x}，上 {loc.y}，宽 {loc.w}，高 {loc.h}</>}</small>
    })}
  </>
}

function Destination({ field }: { field: Field }) {
  return <p>新增到 {field.label} · {[field.meaning, field.subject, field.method, field.unit,
    field.reference, field.timepoint].filter(Boolean).join(' · ')}</p>
}

function Summary({ batch, item }: { batch: Batch, item: Receipt }) {
  return <>
    <small>目标记录 {batch.target.recordId} · 原第 {batch.target.version} 版</small>
    {batch.rows.map(row => <div className={styles.card} key={row.suggestion.id}>
      <Source row={row} item={item} />
      <Destination field={row.field} />
      <small>字段版本 {row.field.fieldVersionId}</small>
    </div>)}
    <pre>批量采纳理由　{batch.decision.reason}</pre>
  </>
}

function Picker({ candidates, options, control, item, cancel, submit }: {
  candidates: Candidate[], options: ReviewFields, control: Props['control'], item: Receipt
  cancel: () => void, submit: (batch: Batch) => void
}) {
  const [picked, setPicked] = useState(new Map<string, string>())
  const [reason, setReason] = useState('')
  const [preview, setPreview] = useState<Batch>()
  const invalidated = [...picked.keys()].some(id => control.blocked.has(id))
  useLayoutEffect(() => {
    if (invalidated) setPicked(old => new Map([...old].filter(([id]) => !control.blocked.has(id))))
    if (invalidated || control.readOnly) setPreview(undefined)
  }, [invalidated, control.readOnly, control.blocked])

  const fresh = new Set(options.pairs.filter(pair => pair.state === 'new')
    .map(pair => pair.suggestionId + '/' + pair.fieldVersionId))
  const available = candidates.flatMap(row => {
    const { id, role } = row.suggestion
    if (control.blocked.has(id)) return []
    const fields = options.fields.filter(field => field.current === null && destinations[role]?.includes(field.role) &&
      fresh.has(id + '/' + field.fieldVersionId))
    return fields.length ? [{ row, fields }] : []
  })
  const used = new Set(picked.values())
  const rows = available.flatMap(({ row, fields }) => {
    const field = fields.find(f => f.fieldVersionId === picked.get(row.suggestion.id))
    return field ? [{ ...row, field }] : []
  })
  const valid = !invalidated && !control.readOnly && rows.length >= 2 && rows.length <= 16 &&
    rows.length === picked.size && used.size === rows.length &&
    !!reason.trim() && reason.length <= 4096 && !/[\u0000\p{Cs}]/u.test(reason)

  function choose(id: string, field?: string) {
    const next = new Map(picked)
    if (field === undefined) next.delete(id)
    else if ((!field || !used.has(field)) && (next.has(id) || next.size < 16)) next.set(id, field)
    setPicked(next)
  }

  function inspect() {
    if (!valid) return
    const choices = rows.map(({ suggestion, field }) => ({ suggestionId: suggestion.id, fieldVersionId: field.fieldVersionId }))
    setPreview({ target: options.target, rows, decision: { choices, confirmed: true, reason } })
  }

  if (preview && valid) return <section className={styles.batch} aria-label="确认批量采纳">
    <h4>核对本次新增的 {rows.length} 项</h4>
    <Summary batch={preview} item={item} />
    <p>确认后将建议值和依据一并写入同一新版本。撤销时会一次撤销这组新增内容。</p>
    <div className={styles.actions}>
      <button type="button" onClick={() => setPreview(undefined)}>返回修改</button>
      <button type="button" className={styles.primary} onClick={() => submit(preview)}>确认批量采纳</button>
    </div>
  </section>

  const enough = available.length >= 2 &&
    new Set(available.flatMap(entry => entry.fields.map(field => field.fieldVersionId))).size >= 2
  return <>
    <h4>批量采纳 · 目标第 {options.target.version} 版</h4>
    <small>目标记录 {options.target.recordId}</small>
    {!enough ? <p role="status">可新增的建议或字段不足两项。请逐项核对已有值、争议项或草稿。</p> : <>
      <p>选择 2 至 16 项，每项指定一个不同的空字段。仅列出没有冲突、尚未处理的明确建议。</p>
      {available.map(({ row, fields }) => {
        const id = row.suggestion.id
        const checked = picked.has(id)
        const field = fields.find(f => f.fieldVersionId === picked.get(id))
        return <div key={id} className={styles.card}>
          <label className={styles.toggle}>
            <input type="checkbox" checked={checked} disabled={control.readOnly || (!checked && picked.size >= 16)}
              onChange={() => choose(id, checked ? undefined : '')} />
            选择建议 {row.number}
          </label>
          <Source row={row} item={item} />
          {checked && <label>建议 {row.number} 的目标字段
            <select disabled={control.readOnly} value={picked.get(id)} onChange={e => choose(id, e.target.value)}>
              <option value="">请选择空字段</option>
              {fields.map(f => <option key={f.fieldVersionId} value={f.fieldVersionId}
                disabled={used.has(f.fieldVersionId) && f !== field}>
                {f.label} · {f.subject} · {f.method} · {f.meaning}
              </option>)}
            </select>
          </label>}
          {field && <Destination field={field} />}
        </div>
      })}
      <label>批量采纳理由
        <textarea rows={2} maxLength={4096} value={reason} disabled={control.readOnly}
          onChange={e => setReason(e.target.value)} />
      </label>
      <small>已选择 {picked.size} 项，已指定 {rows.length} 个字段。请填写核对理由后预览。</small>
    </>}
    <div className={styles.actions}>
      <button type="button" onClick={cancel}>取消批量采纳</button>
      {enough && <button type="button" disabled={!valid} onClick={inspect}>预览批量采纳</button>}
    </div>
  </>
}

function rejected(error: unknown) {
  return error instanceof SessionRequestError && error.code !== 'OPERATION_REUSED' && error.written !== true &&
    !error.retryable && (error.written === false ||
      ['REVIEW_LINK_REQUIRED', 'STALE_PREVIEW', 'VERSION_CONFLICT', 'NOT_FOUND'].includes(error.code))
}

export function ReviewBatch(props: Props) {
  const { item: { job, request, preview }, result, models, signal } = props
  const [owner, setOwner] = useState({ job, request, preview, result, models, signal, key: 0 })
  if (owner.signal !== signal || owner.models !== models || owner.job !== job || owner.request !== request ||
      owner.preview !== preview || owner.result !== result) {
    setOwner({ job, request, preview, result, models, signal, key: owner.key + 1 })
    return null
  }
  return <BatchPanel key={owner.key} {...props} />
}

function BatchPanel({ item, result, active, signal, models, control }: Props) {
  const { job, request, preview } = item
  const [busy, setBusy] = useState(false)
  const [locked, setLocked] = useState(signal.aborted)
  const [options, setOptions] = useState<ReviewFields>()
  const [history, setHistory] = useState<History>()
  const [problem, setProblem] = useState('')
  const [confirmUndo, setConfirmUndo] = useState(false)
  const current = useRef<AbortController | null>(null)
  const candidates = useMemo(() => {
    const board = prepareReview({ job, request, preview, result })
    return board?.rows.flatMap(({ item: suggestion }, index) =>
      destinations[suggestion.role] && !suggestion.uncertain && suggestion.value?.trim()
        ? [{ number: index + 1, suggestion }] : []) ?? []
  }, [job, request, preview, result])

  useLayoutEffect(() => {
    const lock = () => setLocked(true)
    signal.addEventListener('abort', lock, { once: true })
    setBusy(false); setConfirmUndo(false); setOptions(undefined)
    return () => {
      signal.removeEventListener('abort', lock)
      current.current?.abort()
      current.current = null
    }
  }, [active, signal])

  async function compare() {
    if (control.readOnly || signal.aborted || !active || current.current || history) return
    current.current = new AbortController()
    const life = AbortSignal.any([signal, current.current.signal])
    setBusy(true); setProblem('')
    try {
      const fields = await models.fields(job, request, result, life)
      if (!matchesReviewFields(fields, job.jobId, request, result)) throw new Error('INVALID_RESPONSE')
      if (!life.aborted) setOptions(fields)
    } catch {
      if (!life.aborted) setProblem('无法核对此版目标。请检查来源、字段和记录版本后重试。')
    } finally {
      if (!life.aborted) { current.current = null; setBusy(false) }
    }
  }

  async function send(attempt: Attempt, retry = false) {
    const { operation, batch, undo } = attempt
    const ids = batch.decision.choices.map(choice => choice.suggestionId)
    if (!active || signal.aborted || current.current || !models.adoptBatch || !models.undoAdoption) return
    if (!retry && !undo && (history || control.readOnly || ids.some(id => control.blocked.has(id)))) return
    current.current = new AbortController()
    const life = AbortSignal.any([signal, current.current.signal])
    setBusy(true); setConfirmUndo(false); setHistory({ attempt }); setProblem('')
    control.report(ids, undo ? 'undoing' : 'writing')
    try {
      const receipt = undo ? await models.undoAdoption(undo, operation, life)
        : await models.adoptBatch(job, request, batch.decision, operation, life)
      if (life.aborted) return
      const before = undo ?? batch.target
      if (!Check(recordReceipt, receipt) || receipt.recordId !== before.recordId || receipt.runId !== before.runId ||
          receipt.version !== before.version + 1 || receipt.revisionId === before.revisionId ||
          receipt.revisionId === batch.target.revisionId) return
      setHistory({ attempt, receipt })
      control.report(ids, undo ? 'undone' : 'accepted')
    } catch (error) {
      // A later rejection cannot disprove an earlier write with a lost receipt.
      if (life.aborted || retry || !rejected(error)) return
      if (undo) {
        setHistory({ attempt, blocked: '未能撤销，已保留原采纳。请在记录历史核对后续修改或关联。' })
        control.report(ids, 'accepted')
      } else {
        setHistory(undefined); setOptions(undefined)
        setProblem(error instanceof SessionRequestError && error.code === 'REVIEW_LINK_REQUIRED'
          ? '本批未写入。请先关联原始证据，再重新预览。' : '本批未写入。请重新核对材料和目标版本。')
        control.report(ids, undefined)
      }
    } finally {
      if (!life.aborted) { current.current = null; setBusy(false) }
    }
  }

  if (!active || locked || signal.aborted || !models.adoptBatch || !models.undoAdoption ||
      request.targetVersions.length !== 1 || candidates.length < 2) return null
  if (!history) return <section className={styles.batch} aria-label="批量采纳">
    {options ? <Picker candidates={candidates} options={options} control={control} item={item}
      cancel={() => setOptions(undefined)} submit={batch => void send({ batch, operation: crypto.randomUUID() })} /> :
      <button type="button" disabled={busy || control.readOnly} onClick={() => void compare()}>
        {busy ? '正在核对批量采纳…' : '核对批量采纳'}
      </button>}
    {problem && <p role="alert">{problem}</p>}
  </section>

  const { attempt, receipt, blocked } = history
  const { batch, undo } = attempt
  return <section className={styles.batch} aria-label="批量采纳">
    <h4>批量采纳回执</h4>
    <Summary batch={batch} item={item} />
    {busy ? <p role="status">{undo ? '正在撤销本次批量采纳…' : '正在写入所选字段…'}</p> :
      blocked ? <p role="alert">{blocked}</p> :
      !receipt ? <>
        <p role="alert">结果尚未核实。请用原请求重试，或在记录历史中核对。</p>
        <button type="button" onClick={() => void send(attempt, true)}>{undo ? '重试原批量撤销' : '重试原批量采纳'}</button>
      </> : <>
        <p role="status">{undo ? '已撤销本次批量采纳' : '已批量采纳 ' + batch.rows.length + ' 项'} · 第 {receipt.version} 版</p>
        <small>修订 {receipt.revisionId}</small>
        {!undo && (confirmUndo ? <>
          <p>撤销这 {batch.rows.length} 项将追加一个版本，历史版本保留。</p>
          <div className={styles.actions}>
            <button type="button" onClick={() => setConfirmUndo(false)}>取消批量撤销</button>
            <button type="button" onClick={() => void send({ batch, undo: receipt, operation: crypto.randomUUID() })}>
              确认撤销批量采纳</button>
          </div>
        </> : <button type="button" onClick={() => setConfirmUndo(true)}>撤销本次批量采纳</button>)}
      </>}
  </section>
}
