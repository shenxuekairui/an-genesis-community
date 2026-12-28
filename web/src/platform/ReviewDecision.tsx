import { useLayoutEffect, useRef, useState } from 'react'
import { Check } from '@sinclair/typebox/value'
import { fieldValue } from '../../../contracts/field-value.ts'
import type { ModelJob } from '../../../contracts/model-job.ts'
import { selectionKey, type ModelPreview, type PreviewRequest } from '../../../contracts/model-preview.ts'
import type { ModelSuggestion, ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { recordReceipt, type RecordReceipt } from '../../../contracts/records.ts'
import { isFieldCorrection, type FieldCorrection, type FieldDecision } from '../../../contracts/review-adoption.ts'
import type { ReviewFields } from '../../../contracts/review-fields.ts'
import { describeSource } from '../views/review/review.ts'
import type { ReviewFieldControl } from '../views/review/ReviewView.tsx'
import type { Receipt } from './ModelReceipts.tsx'
import type { ModelPort } from './model-requests.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './model-desk.module.css'

type Correction = FieldCorrection['decision']
export type ReviewDecisionControl = ReviewFieldControl
export type ReviewModels = Omit<ModelPort, 'adopt' | 'correct' | 'undoAdoption'> & {
  adopt?(job: ModelJob, request: PreviewRequest, decision: FieldDecision, id: string, signal: AbortSignal): Promise<RecordReceipt>
  correct?(job: ModelJob, request: PreviewRequest, decision: Correction, id: string, signal: AbortSignal): Promise<RecordReceipt>
  undoAdoption?(receipt: RecordReceipt, id: string, signal: AbortSignal): Promise<RecordReceipt>
}
type Selection = { field: ReviewFields['fields'][number], suggestion: ModelSuggestion, target: RecordReceipt }
type Choice = Selection & { decision: FieldDecision | Correction }
type Attempt = {
  choice: Choice, job: ModelJob, request: PreviewRequest, id: string, undo?: RecordReceipt
}
type History = { attempt: Attempt, receipt?: RecordReceipt, blocked?: string, missingLink?: boolean }
const roles = {
  planned: '计划', actual: '实际操作', observation: '观察', result: '结果', interpretation: '解释', hypothesis: '假设',
}

function Summary({ field, suggestion, target, request, preview }: Selection & {
  request: PreviewRequest, preview?: ModelPreview
}) {
  return <>
    <strong>{field.label} · {roles[field.role]} · 第 {target.version} 版</strong>
    <small>{field.subject} · {field.method}</small>
    <pre>建议值　{suggestion.value}</pre>
    <small>建议理由　{suggestion.reason}</small>
    {suggestion.sourceRefs.map(ref => {
      const key = selectionKey(ref)
      const index = request.sourceRefs.findIndex(s => selectionKey(s) === key)
      const part = preview?.renderedInputs.items[index]
      const loc = ref.locator
      return <div key={key}>
        <small>依据　材料 {index + 1} · {describeSource(ref)}
          {loc.kind === 'region' && <> · 左 {loc.x}，上 {loc.y}，宽 {loc.w}，高 {loc.h}</>}</small>
        {part?.kind === 'text' && <pre>原文　{part.text}</pre>}
      </div>
    })}
    <details><summary>核对版本和来源编号</summary>
      <small>原修订 {target.revisionId}</small>
      <small>字段版本 {field.fieldVersionId}</small>
      <small>建议 {suggestion.id}</small>
      {suggestion.sourceRefs.map(ref => <small key={selectionKey(ref)}>来源 {ref.sourceId} · {describeSource(ref)}</small>)}
    </details>
  </>
}

function Replacement({ decision, field }: { decision: Correction, field: Selection['field'] }) {
  return <>
    <pre>人工更正值　{decision.raw}{field.unit && ' ' + field.unit}</pre>
    <pre>更正理由　{decision.reason}</pre>
  </>
}

type CorrectionInput = Pick<Correction, 'raw' | 'reason'>
type DraftProps = {
  draft: CorrectionInput | undefined
  updateDraft: (input: CorrectionInput | undefined) => void
}

function CorrectionEditor({ field, target, suggestion, request, preview, submit, cancel, draft, updateDraft }: Selection & DraftProps & {
  request: PreviewRequest, preview: ModelPreview, submit: (choice: Choice) => void, cancel: () => void
}) {
  const { raw, reason } = draft ?? { raw: '', reason: '' }
  const [confirming, setConfirming] = useState(false)
  const decision: Correction = {
    action: 'correct', suggestionId: suggestion.id, fieldVersionId: field.fieldVersionId, raw, reason, confirmed: true,
  }
  // Validate the decimal spelling against K3 without coercing the original input to Number.
  const numeric = field.unit !== null
  const validNumber = !numeric || Check(fieldValue.properties.value, { kind: 'quantity', raw, unit: field.unit })
  const same = raw === suggestion.value
  const valid = validNumber && !same && isFieldCorrection({ scope: request, decision })
  return <section className={styles.preview} aria-label={confirming ? '确认人工更正' : '人工更正字段'}>
    <h4>{confirming ? '确认人工更正' : '人工更正字段'}</h4>
    <Summary field={field} target={target} suggestion={suggestion} request={request} preview={preview} />
    {confirming ? <>
      <Replacement decision={decision} field={field} />
      <p>只将人工更正值和上述依据写入这个空字段，追加一版记录。原建议仍保留供核对。</p>
    </> : <>
      <p>{numeric ? '单位固定为 ' + field.unit + '，请只填数值，保留原始精度。' : '请按所列依据填写更正后的原文。'}
        本项单独写入，不加入批量采纳。</p>
      <label>更正值
        <textarea rows={numeric ? 1 : 3} value={raw} onChange={event => updateDraft({ raw: event.target.value, reason })} />
      </label>
      {raw && !validNumber && <small>请输入有效数值，最多 256 字，不含单位。</small>}
      {same && <small>与建议一致。如要写入原建议，请取消更正并选择采纳。</small>}
      <label>更正理由
        <textarea rows={2} value={reason} onChange={event => updateDraft({ raw, reason: event.target.value })} />
      </label>
      <small>更正值和理由均为必填。{numeric ? '数值最多 256 字' : '原文最多 4096 字'}，理由最多 4000 字。</small>
      {raw && reason && validNumber && !same && !valid && <small role="alert">请核对输入长度，不能全为空白或包含无效字符。</small>}
    </>}
    <div className={styles.actions}>
      <button type="button" onClick={cancel}>取消更正</button>
      {confirming ? <>
        <button type="button" onClick={() => setConfirming(false)}>返回修改</button>
        <button type="button" className={styles.primary} disabled={!valid}
          onClick={() => valid && submit({ field, target, suggestion, decision })}>确认写入更正</button>
      </> : <button type="button" className={styles.primary} disabled={!valid}
        onClick={() => setConfirming(true)}>预览更正</button>}
    </div>
  </section>
}

export function ReviewDecisionForm({ field, target, suggestion, state, request, submit, readOnly,
  canAdopt, canCorrect, preview, draft, updateDraft }: Selection & DraftProps & {
  readOnly: boolean, canAdopt: boolean, canCorrect: boolean, preview: ModelPreview
  state: ReviewFields['pairs'][number]['state'], request: PreviewRequest, submit: (choice: Choice) => void
}) {
  const [mode, setMode] = useState<'choose' | 'adopt' | 'correct'>('choose')
  const [reason, setReason] = useState('')
  useLayoutEffect(() => { if (readOnly) setMode('choose') }, [readOnly])
  if (readOnly) return null
  if (suggestion.uncertain || !suggestion.value?.trim() || suggestion.role === 'unknown' || suggestion.role === 'relationship') return null
  const flag = state === 'conflict' && field.current !== null
  if (!flag && state !== 'new' && state !== 'same') return null
  const empty = canCorrect && state === 'new' && field.current === null
  if (mode === 'correct' && empty) return <CorrectionEditor field={field} target={target} suggestion={suggestion}
    draft={draft} updateDraft={updateDraft} request={request} preview={preview}
    submit={submit} cancel={() => { updateDraft(undefined); setMode('choose') }} />
  if (mode !== 'adopt' || !canAdopt) return <div className={styles.actions}>
    {canAdopt && <button type="button" onClick={() => setMode('adopt')}>
      {flag ? '标记争议' : '采纳到记录'}</button>}
    {empty && <button type="button" onClick={() => setMode('correct')}>人工更正</button>}
  </div>
  const valid = !!reason.trim() && reason.length <= 4096 && !/[\u0000\p{Cs}]/u.test(reason)
  return <section className={styles.preview} aria-label="确认写入记录">
    <Summary field={field} target={target} suggestion={suggestion} request={request} />
    <p>{flag ? '保留原值并标记争议。裁决前不纳入正式比较。' :
      state === 'same' ? '保留原值和精度，只补充缺少的依据。' : '只将本项建议和依据写入所选字段。'}</p>
    <label>写入理由
      <textarea rows={2} maxLength={4096} value={reason} onChange={event => setReason(event.target.value)} />
    </label>
    {reason && !valid && <small>请填写有效理由，不能全为空白，最多 4096 字。</small>}
    <div className={styles.actions}>
      <button type="button" onClick={() => setMode('choose')}>取消写入</button>
      <button type="button" className={styles.primary} disabled={!valid} onClick={() => valid && submit({
        field, target, suggestion, decision: {
          suggestionId: suggestion.id, fieldVersionId: field.fieldVersionId, action: flag ? 'flag' : 'accept', reason,
        },
      })}>{flag ? '确认标记争议' : '确认采纳'}</button>
    </div>
  </section>
}

function rejection(error: unknown, undo: boolean) {
  if (!(error instanceof SessionRequestError)) return
  if (error.code === 'OPERATION_REUSED') return '操作编号冲突。请在记录历史核对结果，不要重复提交。'
  if (['STALE_PREVIEW', 'VERSION_CONFLICT', 'NOT_FOUND'].includes(error.code) ||
      (error.status >= 400 && error.written === false && !error.retryable)) {
    return undo ? '撤销未获确认。记录可能已有后续修改或关联，请到记录历史核对。' :
      '材料或目标版本已变化，或本项不能写入。请核对记录，重新选择并预览。'
  }
}

// Keep the original submission at job level when the user changes suggestions.
// Only the matching suggestion can recover its receipt or confirm an undo.
export function useReviewDecision({ item: { job, request, preview }, result, models, active, candidate, signal, control }: {
  item: Receipt, result: ModelSuggestions, models: ReviewModels, active: boolean, candidate: string, signal: AbortSignal
  control?: ReviewDecisionControl
}) {
  const [history, setHistory] = useState<History>()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const current = useRef<AbortController | null>(null)
  useLayoutEffect(() => { setHistory(undefined) }, [job, request, preview, result, models, signal])
  useLayoutEffect(() => {
    setBusy(false); setConfirming(false)
    return () => { current.current?.abort(); current.current = null }
  }, [job, request, preview, result, models, signal, active, candidate])

  function reportWritten(decision: Choice['decision']) {
    control?.report(decision.action === 'correct' ? 'corrected' : decision.action === 'flag' ? 'flagged' : 'accepted')
  }

  async function send(attempt: Attempt, retry = false) {
    const { choice: { decision, target }, undo, id } = attempt
    if (!active || signal.aborted || current.current || candidate !== decision.suggestionId ||
        (undo ? !models.undoAdoption : decision.action === 'correct' ? !models.correct : !models.adopt)) return
    current.current = new AbortController()
    const life = AbortSignal.any([signal, current.current.signal])
    setBusy(true); setConfirming(false); setHistory({ attempt })
    control?.report(undo ? 'undoing' : 'writing')
    try {
      // The session client authenticates the original receipt object, including on retry.
      const receipt = undo ? await models.undoAdoption!(undo, id, life) :
        decision.action === 'correct' ? await models.correct!(attempt.job, attempt.request, decision, id, life) :
        await models.adopt!(attempt.job, attempt.request, decision, id, life)
      if (life.aborted) return
      const before = undo ?? target
      if (!Check(recordReceipt, receipt) || receipt.recordId !== before.recordId || receipt.runId !== before.runId) return
      const unchanged = !undo && decision.action === 'accept' &&
        receipt.version === target.version && receipt.revisionId === target.revisionId
      const changed = receipt.version === before.version + 1 && receipt.revisionId !== before.revisionId &&
        receipt.revisionId !== target.revisionId
      if (unchanged || changed) {
        setHistory({ attempt, receipt })
        if (unchanged || undo) control?.report(unchanged ? 'unchanged' : 'undone')
        else reportWritten(decision)
      }
    } catch (error) {
      if (life.aborted) return
      // A rejection on replay cannot rule out an earlier correction with a lost receipt.
      if (retry && decision.action === 'correct') return
      // The adoption endpoint rejects an unlinked range before it starts
      // the field edit. No other unknown outcome may release this key.
      if (!undo && error instanceof SessionRequestError && error.status === 409 &&
          error.code === 'REVIEW_LINK_REQUIRED' && !error.retryable && error.written !== true) {
        setHistory({ attempt, missingLink: true, blocked: '本项未写入。请先在目标记录中关联原始证据，再重新预览。' })
        control?.report(undefined)
        return
      }
      const blocked = rejection(error, !!undo)
      if (blocked) {
        setHistory({ attempt, blocked })
        if (error instanceof SessionRequestError && error.code !== 'OPERATION_REUSED') {
          if (undo) reportWritten(decision)
          else control?.report(undefined)
        }
      }
    } finally {
      if (!life.aborted) { current.current = null; setBusy(false) }
    }
  }
  function submit(choice: Choice) {
    if (!history && !control?.readOnly) void send({ choice, job, request, id: crypto.randomUUID() })
  }
  if (!history) return { submit, history: null }
  const { attempt, receipt, blocked, missingLink } = history
  const { choice, undo } = attempt
  const back = missingLink && <button type="button" onClick={() => setHistory(undefined)}>返回核对</button>
  if (missingLink && choice.decision.suggestionId !== candidate) return { submit, history: <>
    <p>上项未写入，缺少原始证据关联。可返回核对本项。</p>{back}
  </> }
  if (choice.decision.suggestionId !== candidate) return { submit, history: <p role="status">
    此版记录已有其他建议的提交。请从“选择建议”返回该项核对结果。
    <small>{choice.field.label} · {choice.suggestion.value} · {choice.suggestion.reason}</small>
  </p> }
  const unchanged = receipt?.version === choice.target.version
  const correction = choice.decision.action === 'correct' ? choice.decision : undefined
  const saved = undo ? '已撤销本次写入' : correction ? '已人工更正' :
    choice.decision.action === 'flag' ? '已标记争议' : '已采纳到记录'
  return { submit, history: <section className={styles.preview} aria-label="写入回执">
    <Summary {...choice} request={attempt.request} {...(correction && { preview })} />
    {correction ? <Replacement decision={correction} field={choice.field} /> : <pre>写入理由　{choice.decision.reason}</pre>}
    {undo && <small>撤销目标 · 第 {undo.version} 版 · 修订 {undo.revisionId}</small>}
    {busy ? <p role="status">{undo ? '正在核对撤销结果…' : '正在核对写入结果…'}</p> :
      blocked ? <><p role="alert">{blocked}</p>{back}</> :
      !receipt ? <>
        <p role="alert">未能确认{undo ? '撤销' : '写入'}结果。请用原操作重试，核对回执。</p>
        <button type="button" onClick={() => void send(attempt, true)}>{undo ? '重试原撤销' : '重试原写入'}</button>
      </> : <>
        <p role="status">{unchanged ? '依据已齐，未新增版本' : saved} · 第 {receipt.version} 版</p>
        <small>修订 {receipt.revisionId}</small>
        {unchanged ? <button type="button" onClick={() => setHistory(undefined)}>继续核对字段</button> : <>
          <small>如需继续写入，请选择最新版本重新预览。</small>
          {!undo && models.undoAdoption && (confirming ? <>
            <p>撤销第 {receipt.version} 版的本次写入会追加一版，原修订仍保留。</p>
            <div className={styles.actions}>
              <button type="button" onClick={() => setConfirming(false)}>取消撤销</button>
              <button type="button" onClick={() => void send({ ...attempt, id: crypto.randomUUID(), undo: receipt })}>
                确认撤销写入</button>
            </div>
          </> : <button type="button" onClick={() => setConfirming(true)}>撤销本次写入</button>)}
        </>}
      </>}
  </section> }
}
