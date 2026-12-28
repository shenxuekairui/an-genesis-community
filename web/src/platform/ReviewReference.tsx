import { useLayoutEffect, useRef, useState } from 'react'
import { selectionKey, type SelectedSource } from '../../../contracts/model-preview.ts'
import type { RecordReceipt } from '../../../contracts/records.ts'
import type { SourcePage } from '../../../contracts/source-catalog.ts'
import { describeSource } from '../views/review/review.ts'
import type { RecordChoice } from './record-picker-port.ts'
import { SessionRequestError } from './request-error.ts'
import {
  appendReferences, inspectReferences, verifyReferences, type ReferencePlan, type ReviewReferencePort,
} from './review-reference.ts'
import styles from './model-desk.module.css'

type Props = {
  port: ReviewReferencePort | undefined, target: RecordChoice | undefined, refs: SelectedSource[]
  active: boolean, signal: AbortSignal, disabled: boolean, page: SourcePage, discardPreview: () => void
}
type Step =
  | { kind: 'checking' | 'same' | 'failure' }
  | { kind: 'confirm' | 'writing' | 'unknown', plan: ReferencePlan }
  | { kind: 'reading' | 'retryRead', plan: ReferencePlan, receipt: RecordReceipt }
  | { kind: 'reselect', id: string, version: number, message: string, verified: boolean }

function Missing({ plan: { before, missing } }: { plan: ReferencePlan }) {
  return <>
    <strong>目标第 {before.version} 版缺少 {missing.length} 处证据</strong>
    <small>{before.body.slice(0, 80) || '无正文'} · {before.recordId}</small>
    {missing.map(({ ref, position }) => <div key={selectionKey(ref)}>
      <p>材料 {position} · {describeSource(ref)}</p>
      {ref.locator.kind === 'region' && <p>左 {ref.locator.x} · 上 {ref.locator.y} · 宽 {ref.locator.w} · 高 {ref.locator.h}</p>}
      <small>来源 {ref.sourceId}</small>
    </div>)}
  </>
}

function rejected(error: unknown): error is SessionRequestError {
  return error instanceof SessionRequestError && !error.retryable && (
    error.written === false || (error.status === 409 &&
      ['VERSION_CONFLICT', 'ATTACHMENT_MISSING', 'STALE_PREVIEW', 'OPERATION_REUSED'].includes(error.code)))
}

export function useReviewReference({ port, target, refs, page, active, signal, disabled, discardPreview }: Props) {
  const [step, setStep] = useState<Step>()
  const flight = useRef<AbortController | null>(null)
  const checking = useRef<AbortController | null>(null)

  useLayoutEffect(() => {
    setStep(undefined)
    return () => { flight.current?.abort(); flight.current = null }
  }, [port?.readRecord, port?.executeRecordCommand, port?.verify, signal])
  useLayoutEffect(() => {
    // A changed selection invalidates consent to append. A submitted command
    // remains pinned to its own snapshot until its outcome is known.
    setStep(previous => {
      if (previous?.kind === 'reselect') {
        return target?.id === previous.id && target.version === previous.version ? previous : undefined
      }
      return previous && 'plan' in previous && previous.kind !== 'confirm' ? previous : undefined
    })
    return () => { checking.current?.abort(); checking.current = null }
  }, [port?.readRecord, port?.executeRecordCommand, port?.verify, signal, active, refs, target])

  function cancel() {
    checking.current?.abort()
    checking.current = null
    setStep(undefined)
  }

  async function check() {
    if (!active || signal.aborted || disabled || !port?.executeRecordCommand || !target ||
        checking.current || flight.current) return
    discardPreview()
    const controller = new AbortController()
    checking.current = controller
    const life = AbortSignal.any([signal, controller.signal])
    setStep({ kind: 'checking' })
    try {
      const plan = await inspectReferences(port, target, refs, page, life)
      if (!life.aborted) setStep(plan.missing.length ? { kind: 'confirm', plan } : { kind: 'same' })
    } catch (error) {
      if (life.aborted) return
      if (error instanceof SessionRequestError && ['VERSION_CONFLICT', 'NOT_FOUND'].includes(error.code)) {
        setStep({ kind: 'reselect', id: target.id, version: target.version, verified: false,
          message: '目标记录已变化或不可用，本次未关联。' })
      } else setStep({ kind: 'failure' })
    } finally {
      if (checking.current === controller) checking.current = null
    }
  }

  async function submit(plan: ReferencePlan, known?: RecordReceipt) {
    if (!active || signal.aborted || disabled || !port || flight.current || checking.current) return
    const controller = new AbortController()
    flight.current = controller
    const life = AbortSignal.any([signal, controller.signal])
    function finish(message: string, verified = false) {
      if (!life.aborted) setStep({ kind: 'reselect', id: plan.before.recordId, version: plan.before.version, message, verified })
    }
    let receipt = known
    try {
      if (!receipt) {
        setStep({ kind: 'writing', plan })
        const saved = await appendReferences(port, plan, life)
        if (life.aborted) return
        if (!saved) return finish('关联回执与目标不符，请到记录历史核对。')
        receipt = saved
      }
      setStep({ kind: 'reading', plan, receipt })
      const result = await verifyReferences(port, plan, receipt, life)
      if (result === 'later') return finish('已收到第 ' + receipt.version + ' 版回执，记录又有修改，请到历史核对。')
      finish('已关联 ' + plan.missing.length + ' 处证据，已核对第 ' + receipt.version + ' 版。', true)
    } catch (error) {
      if (life.aborted) return
      if (receipt) setStep({ kind: 'retryRead', plan, receipt })
      else if (rejected(error)) finish(error.code === 'VERSION_CONFLICT' ?
        '目标版本冲突，请核对最新记录。' : '关联请求未获确认，请检查原件和记录历史。')
      else setStep({ kind: 'unknown', plan })
    } finally {
      if (flight.current === controller) flight.current = null
    }
  }

  const pending = !!step && 'plan' in step && step.kind !== 'confirm'
  // ModelDesk keeps this panel mounted while busy, even offline. Preserve
  // the outcome across a hidden completion until the old target is retired.
  const hold = pending || step?.kind === 'reselect'
  const blockPreview = hold || step?.kind === 'confirm' || step?.kind === 'checking'
  const available = !!port?.executeRecordCommand && !!target && refs.length > 0
  const panel = (available || hold) && active && !signal.aborted && !disabled && <>
    {!blockPreview && <div className={styles.actions}>
      <button type="button" onClick={() => void check()}>核对并关联证据</button>
      <small>可选。先检查所选片段，确认后才会修改目标记录。</small>
    </div>}
    {step?.kind === 'failure' && <p role="alert">暂时无法核对记录或所选材料。请刷新来源后重试。</p>}
    {step?.kind === 'same' && <p role="status">所选证据均已关联，未新增版本。</p>}
    {step?.kind === 'checking' && <div className={styles.actions}>
      <span role="status">正在核对证据…</span>
      <button type="button" onClick={cancel}>取消核对</button>
    </div>}
    {step?.kind === 'reselect' && <div className={styles.preview}>
      <p role={step.verified ? 'status' : 'alert'}>{step.message}</p>
      <p>请更换核对记录，选用最新版本后重新预览。若只整理材料，可取消目标。</p>
    </div>}
    {step && 'plan' in step && <section aria-label="关联证据" className={styles.preview}>
      {step.kind === 'confirm' && <>
        <Missing plan={step.plan} />
        <p>仅追加以上引用，记录将新增一版。不会发送给模型。</p>
        <div className={styles.actions}>
          <button type="button" onClick={cancel}>取消关联</button>
          <button type="button" className={styles.primary} onClick={() => void submit(step.plan)}>确认关联证据</button>
        </div>
      </>}
      {step.kind === 'writing' && <p role="status">正在关联证据…</p>}
      {step.kind === 'unknown' && <>
        <p role="alert">尚未收到关联回执。请用原操作核对结果，所选记录和片段已固定。</p>
        <Missing plan={step.plan} />
        <button type="button" onClick={() => void submit(step.plan)}>重试原关联</button>
      </>}
      {step.kind === 'reading' && <p role="status">正在核对第 {step.receipt.version} 版…</p>}
      {step.kind === 'retryRead' && <>
        <p role="alert">已收到第 {step.receipt.version} 版关联回执，暂未核对新版内容。重新读取不会再次写入。</p>
        <button type="button" onClick={() => void submit(step.plan, step.receipt)}>重新读取关联结果</button>
        <button type="button" onClick={() => setStep({ kind: 'reselect', id: step.plan.before.recordId,
          version: step.plan.before.version, verified: false, message: '已停止回读，请到记录历史核对关联结果。' })}>停止回读</button>
      </>}
    </section>}
  </>
  return { panel, pending, hold, blockPreview }
}
