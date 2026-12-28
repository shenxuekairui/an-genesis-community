import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { matchesReviewFields, type ReviewFields } from '../../../contracts/review-fields.ts'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { prepareReview } from '../views/review/review.ts'
import type { Receipt } from './ModelReceipts.tsx'
import { ReviewDecisionForm, useReviewDecision, type ReviewDecisionControl, type ReviewModels } from './ReviewDecision.tsx'
import { SessionRequestError } from './request-error.ts'
import styles from './model-desk.module.css'

const states = {
  new: '尚无已确认值。请先核实证据和含义。', same: '与原值一致，不重复计为独立证据。',
  conflict: '存在冲突。原值保留，请对照原始材料。', disputed: '此字段处于争议中，需人工裁决。',
  manual: '依据或字段条件不足，请手工核对。',
}

// The workspace may now contain a different job's selection. Only move
// focus within this signed-in desk. Never replay a ticket or transfer scope.
function StaleTarget({ signal }: { signal: AbortSignal }) {
  const message = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(false)
  function picker() {
    if (signal.aborted) return
    const desk = message.current?.closest('section[aria-label="AI 整理工作区"]')
    const target = desk?.querySelector<HTMLButtonElement>('button[data-review-target]')
    if (target && !target.matches(':disabled') && !target.closest('[hidden], [inert]')) return target
  }
  useLayoutEffect(() => {
    const desk = message.current?.closest('section[aria-label="AI 整理工作区"]')
    if (!desk) return
    // Saving settings can unmount the entire selection panel. A pending
    // confirmation or source refresh can also temporarily lock the picker.
    let visible = !!picker()
    setAvailable(visible)
    const update = () => {
      const next = !!picker()
      if (visible === next) return
      visible = next
      setAvailable(next)
    }
    const observer = new MutationObserver(update)
    observer.observe(desk, { childList: true, subtree: true, attributeFilter: ['hidden', 'disabled', 'inert'] })
    signal.addEventListener('abort', update, { once: true })
    return () => {
      observer.disconnect()
      signal.removeEventListener('abort', update)
    }
  }, [signal])
  return <div ref={message} className={styles.preview}>
    <p role="alert">材料或目标记录可能已更新，或已无法访问。本次未写入，旧版建议不会覆盖最新记录。</p>
    <p>可对照本项原文手工整理，无需再次发送给模型。</p>
    {available && <>
      <p>工作台可能保留了其他任务的材料。请重新核对选区和上下文，选择同一记录的最新版，再预览并确认发送。</p>
      <button type="button" onClick={() => {
        const target = picker()
        if (!target) { setAvailable(false); return }
        target.focus()
        target.scrollIntoView?.({ block: 'center' })
      }}>返回工作台选择核对记录</button>
    </>}
  </div>
}

type CorrectionDraft = {
  fieldVersionId: string, revisionId: string, label: string, raw: string, reason: string
}

export function ReviewFieldsPanel(props: {
  control?: ReviewDecisionControl
  candidate: string, item: Receipt, result: ModelSuggestions, models: ReviewModels, active: boolean, signal: AbortSignal
}) {
  const { candidate, item, result, models, active, signal } = props
  const { history, submit } = useReviewDecision(props)
  const [options, setOptions] = useState<ReviewFields>()
  const [fieldId, setFieldId] = useState('')
  const [problem, setProblem] = useState<'stale' | 'unavailable'>()
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const { job, request, preview } = item
  const [corrections, setCorrections] = useState(() => new Map<string, CorrectionDraft>())
  const notify = props.control?.onCorrectionIds
  useLayoutEffect(() => {
    const clear = () => { setCorrections(new Map()); notify?.([]) }
    signal.addEventListener('abort', clear, { once: true })
    clear()
    return () => signal.removeEventListener('abort', clear)
  }, [signal, models, job, request, preview, result, notify])
  function remember(edit: CorrectionDraft | undefined) {
    const next = new Map(corrections)
    if (edit && (edit.raw || edit.reason)) next.set(candidate, edit)
    else next.delete(candidate)
    setCorrections(next)
    if (next.size !== corrections.size) notify?.([...next.keys()])
  }
  const pending = corrections.get(candidate)
  const canCorrect = useMemo(() => !!models.correct && !!options &&
    !!prepareReview({ job, request, result, preview }), [models, options, job, request, result, preview])
  useLayoutEffect(() => {
    setOptions(undefined); setProblem(undefined); setBusy(false)
    setFieldId('')
    return () => { controller.current?.abort(); controller.current = null }
  }, [active, candidate, job, request, preview, result, signal, models])
  const target = request.targetVersions[0]
  if (!active || !target || request.targetVersions.length !== 1 || signal.aborted) return null

  async function compare() {
    if (!active || controller.current || signal.aborted) return
    controller.current = new AbortController()
    const life = AbortSignal.any([signal, controller.current.signal])
    setBusy(true); setOptions(undefined); setProblem(undefined)
    try {
      const next = await models.fields(job, request, result, life)
      if (!matchesReviewFields(next, job.jobId, request, result)) throw new Error('INVALID_RESPONSE')
      if (!life.aborted) {
        if (pending && pending.revisionId !== next.target.revisionId) remember(undefined)
        setOptions(next)
      }
    } catch (error) {
      if (life.aborted) return
      setProblem(error instanceof SessionRequestError && [404, 409].includes(error.status) ? 'stale' : 'unavailable')
    } finally {
      if (!life.aborted) { controller.current = null; setBusy(false) }
    }
  }

  const retained = pending && <section className={styles.preview} aria-label="未提交的更正">
    <h5>未提交的更正 · {pending.label}</h5>
    <p>本页只保留了输入内容，请重新核对后再使用。</p>
    <pre>{pending.raw}</pre>
    <pre>{pending.reason}</pre>
    <button type="button" onClick={() => remember(undefined)}>放弃这项更正草稿</button>
  </section>
  if (history) return <section aria-label="核对目标字段" className={styles.suggestion}>
    <h4>目标记录 · 原第 {target.version} 版</h4>
    <small>{target.recordId}</small>
    {history}
    {retained}
  </section>
  const field = options?.fields.find(f => f.fieldVersionId === fieldId)
  const sameField = pending && pending.fieldVersionId === fieldId && pending.revisionId === options?.target.revisionId
  const suggestion = result.suggestions.find(s => s.id === candidate)
  const state = options?.pairs.find(p => p.suggestionId === candidate && p.fieldVersionId === fieldId)?.state
  return <section aria-label="核对目标字段" className={styles.suggestion}>
    <h4>目标记录 · 第 {target.version} 版</h4>
    <small>{target.recordId}</small>
    <p>核对只读取原值，不会再次请求模型。写入记录前需单独确认。</p>
    {problem || props.control?.readOnly ? retained : pending && !sameField && <div className={styles.preview}>
      <p>本页保留了「{pending.label}」的更正草稿。重新核对并选择原字段后，点「人工更正」继续。</p>
      <button type="button" onClick={() => remember(undefined)}>放弃这项更正草稿</button>
    </div>}
    <button type="button" disabled={busy} onClick={() => void compare()}>
      {busy ? '正在读取…' : options ? '重新核对字段' : '核对目标字段'}
    </button>
    {problem === 'stale' && <StaleTarget signal={signal} />}
    {problem === 'unavailable' && <p role="alert">暂时无法核对所选字段。可缩小选区或继续人工复核。</p>}
    {options && (!options.fields.length ? <p role="status">此版记录没有已绑定字段。</p> :
      !result.suggestions.length ? <p role="status">本次没有可对照的建议。</p> : <>
        <label>比对字段
          <select value={fieldId} onChange={event => setFieldId(event.target.value)}>
            <option value="">选择记录中的字段</option>
            {options.fields.map((f, i) => <option key={f.fieldVersionId} value={f.fieldVersionId}>
              {i + 1} · {f.label} · {f.subject} · {f.method}
            </option>)}
          </select>
        </label>
        {field && <>
          <p>{[field.meaning, field.unit, field.reference, field.timepoint].filter(Boolean).join(' · ')}</p>
          <pre>原值　{field.current ?? '无可直接显示的确认值'}</pre>
        </>}
        {state && <p role="status">{states[state]}</p>}
        {(!pending || sameField) && (models.adopt || canCorrect) && field && suggestion && state &&
        <ReviewDecisionForm key={candidate + '/' + fieldId}
          draft={pending} updateDraft={input => remember(input && { ...input, fieldVersionId: fieldId,
            label: field.label, revisionId: options.target.revisionId })}
          canAdopt={!!models.adopt && !pending} canCorrect={canCorrect} preview={preview}
          field={field} suggestion={suggestion} state={state} target={options.target}
          readOnly={props.control?.readOnly ?? false} request={request}
          submit={choice => { remember(undefined); submit(choice) }} />}
      </>)}
  </section>
}
