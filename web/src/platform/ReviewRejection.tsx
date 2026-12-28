import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import {
  isRejectionReceipt, isRejectSuggestion, isUndoRejection, validRejectionReason,
  type RejectionReceipt, type RejectSuggestion, type UndoRejection,
} from '../../../contracts/review-rejections.ts'
import { describeSource, prepareReview, roles, type ReviewRow } from '../views/review/review.ts'
import type { Receipt } from './ModelReceipts.tsx'
import type { ModelPort } from './model-requests.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './model-desk.module.css'

type Decision = RejectSuggestion['decision']
type RejectionPort = {
  rejectSuggestion(job: Receipt['job'], scope: Receipt['request'], decision: Decision,
    operationId: string, signal: AbortSignal): Promise<RejectionReceipt>
  undoRejection(rejectionId: string, decision: UndoRejection, operationId: string,
    signal: AbortSignal): Promise<RejectionReceipt>
}
export type ReviewRejectionProps = {
  item: Receipt, result: ModelSuggestions, candidate: string, active: boolean, signal: AbortSignal, readOnly: boolean
  models: Pick<ModelPort & RejectionPort, keyof RejectionPort>
  reversals?: readonly RejectionReceipt[]
  report: (state: 'writing' | 'rejected' | 'undoing' | undefined) => void
}
type Attempt = { id: string } & (
  { kind: 'reject', decision: Decision } |
  { kind: 'undo', decision: UndoRejection, original: RejectionReceipt }
)

function matches(value: RejectionReceipt, attempt: Attempt, jobId: string, row: ReviewRow) {
  if (!isRejectionReceipt(value)) return false
  if (attempt.kind === 'undo') {
    return value.reversal?.reason === attempt.decision.reason && Equal({ ...value, reversal: null }, attempt.original)
  }
  return value.reversal === null && value.reason === attempt.decision.reason &&
    value.origin?.jobId === jobId && value.origin.suggestionId === row.item.id &&
    Equal(value.basis, { sourceRefs: row.item.sourceRefs, targetRef: row.item.targetRef ?? null })
}

function Basis({ item, row }: { item: Receipt, row: ReviewRow }) {
  const suggestion = row.item
  const target = suggestion.targetRef
  return <>
    <strong>{roles[suggestion.role]} · {row.unclear ? '识别不明确' : '本项建议'}</strong>
    {!row.unclear && <pre>建议内容　{suggestion.value}</pre>}
    <small>建议理由　{suggestion.reason}</small>
    <p>{target ? '目标记录 ' + target.recordId + ' · 第 ' + target.version + ' 版' : '未指定目标记录'}</p>
    {row.materials.map(index => {
      const ref = item.request.sourceRefs[index]!
      const loc = ref.locator
      const part = item.preview.renderedInputs.items[index]!
      const name = '材料 ' + (index + 1) + ' · ' + describeSource(ref)
      return <figure key={index}>
        <figcaption>{name}</figcaption>
        <small>来源编号 {ref.sourceId}</small>
        {loc.kind === 'region' && <small>选区比例　左 {loc.x}，上 {loc.y}，宽 {loc.w}，高 {loc.h}</small>}
        {part.kind === 'text' ? <pre>{part.text}</pre> :
          <img src={'data:image/png;base64,' + part.pngBase64} alt={name} />}
      </figure>
    })}
    <details><summary>核对建议编号</summary>
      <small>任务 {item.job.jobId}</small>
      <small>建议 {suggestion.id}</small>
    </details>
  </>
}

function Confirm({ item, row, undo, submit }: {
  item: Receipt, row: ReviewRow, undo: boolean, submit: (reason: string) => void
}) {
  const [reason, setReason] = useState('')
  const [open, setOpen] = useState(false)
  if (!open) return <button type="button" onClick={() => setOpen(true)}>{undo ? '撤销拒绝' : '拒绝此建议'}</button>
  const valid = validRejectionReason(reason)
  const title = undo ? '确认撤销拒绝' : '确认拒绝建议'
  return <section className={styles.preview} aria-label={title}>
    <h4>{title}</h4>
    <Basis item={item} row={row} />
    <p>{undo ? '撤销后此项可重新复核，原拒绝理由和撤销理由都会保留。' :
      '只登记本项拒绝和理由，保留建议及出处。'}不会新增原记录版本，也不会向模型发送材料。</p>
    <label>{undo ? '撤销理由' : '拒绝理由'}
      <textarea rows={3} value={reason} onChange={event => setReason(event.currentTarget.value)} />
    </label>
    <small>请填写理由，最多 2000 字。</small>
    {reason && !valid && <small role="alert">理由不能全为空白、超过 2000 字或含无效字符。</small>}
    <div className={styles.actions}>
      <button type="button" onClick={() => { setOpen(false); setReason('') }}>{undo ? '取消撤销' : '取消拒绝'}</button>
      <button type="button" className={styles.primary} disabled={!valid} onClick={() => {
        if (!valid) return
        setOpen(false); setReason(''); submit(reason)
      }}>
        {undo ? '确认撤销拒绝' : '确认拒绝'}
      </button>
    </div>
  </section>
}

function Entry({ receipt }: { receipt: RejectionReceipt }) {
  return <section className={styles.preview} aria-label="拒绝回执">
    <strong role="status">{receipt.reversal ? '已撤销拒绝' : '已拒绝此建议'}</strong>
    <pre>拒绝理由　{receipt.reason}</pre>
    <small>拒绝时间 {receipt.recordedAt}</small>
    {receipt.reversal && <>
      <pre>撤销理由　{receipt.reversal.reason}</pre>
      <small>撤销时间 {receipt.reversal.recordedAt}</small>
    </>}
    <small>拒绝编号 {receipt.rejectionId}</small>
  </section>
}

// The host keeps one keyed component per suggestion. Hiding it discards an
// unconfirmed prompt, but never the key or payload of an unresolved write.
export function ReviewRejection(props: ReviewRejectionProps) {
  const { item: { job, request, preview }, result, candidate, signal, models } = props
  const [owner, setOwner] = useState({ job, request, preview, result, candidate, signal, models, generation: 0 })
  if (owner.signal !== signal || owner.candidate !== candidate || owner.job !== job ||
      owner.request !== request || owner.preview !== preview || owner.result !== result ||
      owner.models.rejectSuggestion !== models.rejectSuggestion || owner.models.undoRejection !== models.undoRejection) {
    setOwner({ job, request, preview, result, candidate, signal, models, generation: owner.generation + 1 })
    return null
  }
  if (!models.rejectSuggestion || !models.undoRejection) return null
  return <BoundRejection key={owner.generation} {...props} />
}

function BoundRejection({ item, result, candidate, active, signal, readOnly, models, report, reversals }: ReviewRejectionProps) {
  const { job, request, preview } = item
  const [closed, setClosed] = useState(signal.aborted)
  const [receipt, setReceipt] = useState<RejectionReceipt>()
  const [pending, setPending] = useState<Attempt>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const flight = useRef<AbortController | null>(null)
  const row = useMemo(() => {
    if (!active || closed || signal.aborted) return
    return prepareReview({ job, request, preview, result })?.rows.find(r => r.item.id === candidate)
  }, [job, request, preview, result, candidate, active, closed, signal])
  useLayoutEffect(() => {
    if (!active || signal.aborted) return
    const close = () => setClosed(true)
    signal.addEventListener('abort', close, { once: true })
    setBusy(false)
    return () => {
      signal.removeEventListener('abort', close)
      flight.current?.abort(); flight.current = null
    }
  }, [active, signal])

  const rejected = receipt?.reversal === null ? receipt : undefined
  // An explicit history read can settle a reversal made in another session.
  // Never infer a reversal from an absent page, a job id or a similar reason.
  useLayoutEffect(() => {
    if (!rejected || closed || signal.aborted) return
    const verified = reversals?.find(entry => entry.rejectionId === rejected.rejectionId)
    if (!verified?.reversal || !isRejectionReceipt(verified) ||
        !Equal({ ...verified, reversal: null }, rejected)) return
    flight.current?.abort()
    flight.current = null
    setReceipt(verified); setBusy(false); setProblem(''); setPending(undefined)
    report(undefined)
  }, [rejected, closed, signal, reversals, report])

  async function send(attempt: Attempt) {
    if (!row || !active || signal.aborted || flight.current || (pending && pending !== attempt)) return
    const undo = attempt.kind === 'undo'
    if (!pending && (undo ? attempt.original !== rejected : readOnly || rejected)) return
    const controller = new AbortController()
    flight.current = controller
    const life = AbortSignal.any([signal, controller.signal])
    setPending(attempt); setBusy(true); setProblem('')
    report(undo ? 'undoing' : 'writing')
    try {
      const value = undo ? await models.undoRejection(attempt.original.rejectionId, attempt.decision, attempt.id, life) :
        await models.rejectSuggestion(job, request, attempt.decision, attempt.id, life)
      if (life.aborted || !matches(value, attempt, job.jobId, row)) return
      setReceipt(value); setPending(undefined)
      report(undo ? undefined : 'rejected')
    } catch (error) {
      if (life.aborted || !(error instanceof SessionRequestError)) return
      // A later refusal cannot disprove an earlier commit with a lost receipt.
      if (pending || error.retryable || error.written === true) return
      if (error.code === 'OPERATION_REUSED') {
        setProblem('操作编号冲突，请在拒绝历史中核对结果。')
        return
      }
      if (error.written === false || (error.status === 409 && ['STALE_PREVIEW', 'VERSION_CONFLICT'].includes(error.code)) ||
          (error.status === 404 && error.code === 'NOT_FOUND')) {
        setPending(undefined)
        setProblem(undo ? '未能撤销拒绝，请核对拒绝历史。' : '本项未能登记拒绝，请重新核对材料和目标版本。')
        report(undo ? 'rejected' : undefined)
      }
    } finally {
      if (flight.current === controller) flight.current = null
      if (!life.aborted) setBusy(false)
    }
  }

  function submit(reason: string) {
    if (pending || !validRejectionReason(reason)) return
    if (rejected) {
      const decision: UndoRejection = { reason, confirmed: true }
      if (isUndoRejection(decision)) void send({ kind: 'undo', decision, original: rejected, id: crypto.randomUUID() })
    } else {
      const decision: Decision = { suggestionId: candidate, reason, confirmed: true }
      if (isRejectSuggestion({ scope: request, decision })) void send({ kind: 'reject', decision, id: crypto.randomUUID() })
    }
  }

  if (!active || closed || signal.aborted || !row || (readOnly && !pending && !receipt && !problem)) return null
  return <section className={styles.suggestion} aria-label="单项拒绝">
    {receipt && <Entry receipt={receipt} />}
    {problem && <p role="alert">{problem}</p>}
    {pending ? <section className={styles.preview} aria-label="待核对的拒绝操作">
      <Basis item={item} row={row} />
      <pre>{pending.kind === 'undo' ? '撤销理由' : '拒绝理由'}　{pending.decision.reason}</pre>
      {busy ? <p role="status">{pending.kind === 'undo' ? '正在撤销拒绝…' : '正在登记拒绝…'}</p> :
        !problem && <>
          <p role="alert">未能确认结果，请用原操作重试或查看拒绝历史。</p>
          <button type="button" onClick={() => void send(pending)}>
            {pending.kind === 'undo' ? '重试原撤销' : '重试原拒绝'}
          </button>
        </>}
    </section> : (rejected || !readOnly) &&
      <Confirm item={item} row={row} undo={!!rejected} submit={submit} />}
  </section>
}
