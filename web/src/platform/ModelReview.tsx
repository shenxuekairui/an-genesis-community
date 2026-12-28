import { useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { Preferences } from '../../../contracts/identity.ts'
import { isPreviewRequest, type ModelOption, type PreviewRequest, type SelectedSource } from '../../../contracts/model-preview.ts'
import type { SourcePage } from '../../../contracts/source-catalog.ts'
import type { ModelPort, PreparedModelRequest } from './model-requests.ts'
import { RecordPicker } from './RecordPicker.tsx'
import type { RecordChoice, RecordPickerPort } from './record-picker-port.ts'
import { useReviewReference } from './ReviewReference.tsx'
import type { ReviewReferencePort } from './review-reference.ts'
import { SessionRequestError } from './request-error.ts'
import type { Receipt } from './ModelReceipts.tsx'
import styles from './model-desk.module.css'

type Props = {
  picker?: RecordPickerPort | undefined
  reference?: ReviewReferencePort | undefined
  target: RecordChoice | undefined, setTarget: (value: RecordChoice | undefined) => void
  models: ModelPort, base: Preferences, options: ModelOption[], page: SourcePage, refs: SelectedSource[]
  context: string, signal: AbortSignal, active?: boolean, last: Receipt | undefined
  onBusy: (busy: boolean) => void, onReceipt: (item: Receipt) => void
}

function corresponds(ticket: PreparedModelRequest, page: SourcePage) {
  return ticket.request.sourceRefs.every((ref, i) => {
    const source = page.items.find(row => row.sourceId === ref.sourceId && row.version === ref.version)?.source
    const item = ticket.display.renderedInputs.items[i]
    if (ref.locator.kind === 'text') {
      const { start, end } = ref.locator
      return source?.kind === 'text' && item?.kind === 'text' && item.text === Array.from(source.text).slice(start, end).join('')
    }
    return source?.kind === 'managed' && item?.kind === 'image'
  })
}

export function ModelReview({ picker, reference, target, setTarget, models, base, options, page, refs, context, signal, active = true, last, onBusy, onReceipt }: Props) {
  const [selecting, setSelecting] = useState(false)
  const [images, setImages] = useState<ReadonlySet<number>>(new Set())
  const [imageError, setImageError] = useState(false)
  const [ticket, setTicket] = useState<PreparedModelRequest>()
  const [loading, setLoading] = useState(false)
  const [sending, setSending] = useState(false)
  const [message, setMessage] = useState('')
  const previewTask = useRef<AbortController | undefined>(undefined)
  const submitting = useRef(false)
  const [attempt, setAttempt] = useState<{ key: string, retryOf: string | undefined }>()
  const text = refs.some(ref => ref.locator.kind === 'text')
  const image = refs.some(ref => ref.locator.kind !== 'text')
  const modelId = image ? base.visionModelId : base.textModelId
  const choice = options.find(option => option.modelId === modelId)
  const valid = !!choice && (!text || base.textModelId === modelId) && (!image || choice.vision) &&
    (!(text || context) || choice.text)
  const scope: PreviewRequest = { modelId: modelId ?? '', context, sourceRefs: refs, targetVersions: target ? [{ recordId: target.id, version: target.version }] : [] }
  const ready = ticket && Equal(ticket.request, scope) && corresponds(ticket, page) ? ticket : undefined
  const visible = ready && !imageError &&
    ready.display.renderedInputs.items.every((item, i) => item.kind === 'text' || images.has(i))
  const failedJob = last && (last.job.status === 'failed' || last.job.status === 'cancelled') &&
    Equal(scope, last.request) ? last.job.jobId : undefined
  const retryOf = attempt ? attempt.retryOf : failedJob

  function discard() {
    previewTask.current?.abort()
    previewTask.current = undefined
    models.discard()
    setTicket(undefined); setLoading(false); setMessage('')
    setAttempt(undefined)
  }
  const link = useReviewReference({
    port: picker ? reference : undefined, target, refs, page, active, signal, discardPreview: discard,
    disabled: !!attempt || sending || loading || selecting,
  })
  const hold = link.hold || !!attempt || sending
  useLayoutEffect(() => { onBusy(hold) }, [hold, onBusy])
  useLayoutEffect(() => {
    discard()
    return () => { previewTask.current?.abort(); models.discard() }
  }, [models, signal, refs, context, base.version, target])
  useLayoutEffect(() => {
    if (!ticket || attempt) return
    const delay = Math.max(0, Date.parse(ticket.display.expiresAt) - Date.now())
    const timer = window.setTimeout(() => {
      discard()
      setMessage('预览已过期。请重新核对发送内容。')
    }, Math.min(300000, delay))
    return () => window.clearTimeout(timer)
  }, [ticket, attempt])

  async function prepare() {
    if (!active || link.blockPreview || attempt || signal.aborted || submitting.current || !valid || !isPreviewRequest(scope)) return
    discard()
    const control = new AbortController()
    previewTask.current = control
    const life = AbortSignal.any([control.signal, signal])
    setLoading(true)
    try {
      const next = await models.preview(scope, life)
      if (life.aborted) return
      if (!corresponds(next, page)) {
        models.discard()
        setMessage('预览和已选材料不一致。请重新选择。')
        return
      }
      setImages(new Set()); setImageError(false)
      setTicket(next)
    } catch {
      if (!life.aborted) setMessage('无法准备预览，请检查来源版本和图片范围。可以缩小选区或继续手动记录。')
    } finally { if (!life.aborted) setLoading(false) }
  }

  async function confirm() {
    if (!active || link.blockPreview || !ready || (!attempt && !visible) || !valid || submitting.current || signal.aborted) return
    submitting.current = true; setSending(true); setMessage('')
    // The preceding job can change status while its successor awaits a
    // receipt. Pin the original route as well as the operation key.
    const original = attempt ?? { key: crypto.randomUUID(), retryOf }
    setAttempt(original)
    try {
      const job = await ready.confirm(original.key, signal, original.retryOf)
      if (signal.aborted) return
      // Register the receipt before fetching or presenting any suggestions.
      onReceipt({ job, request: ready.request, preview: ready.display })
      discard()
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof SessionRequestError && (
        (!attempt && error.status === 0 && error.code === 'INVALID_INPUT') ||
        (error.status === 400 && error.code === 'INVALID_INPUT') ||
        (error.status === 409 && (error.code === 'VERSION_CONFLICT' || error.code === 'OPERATION_REUSED')) ||
        (error.status === 429 && error.code === 'RATE_LIMITED')
      )) {
        discard()
        setMessage(error.status === 429 ? '已达到请求上限。请稍后重新预览。' : '原预览已失效。请重新核对材料和模型。')
      } else setMessage('尚未核实任务是否创建。重试只使用原操作编号和原预览，不会重复创建任务。')
    } finally {
      submitting.current = false
      if (!signal.aborted) setSending(false)
    }
  }
  return <>
    {picker && <div className={styles.actions}>
      {target && <p>核对目标　{target.body.slice(0, 80) || '无正文'} · 第 {target.version} 版</p>}
      <button type="button" data-review-target="" disabled={!!attempt || sending || loading || link.pending}
        onClick={() => setSelecting(true)}>{target ? '更换核对记录' : '选择核对记录（可选）'}</button>
      {target && <button type="button" disabled={!!attempt || sending || loading || link.pending}
        onClick={() => setTarget(undefined)}>取消目标</button>}
      {selecting && active && <RecordPicker mode="review" version={target?.version ?? 0} port={picker}
        sending={false} onClose={() => setSelecting(false)}
        onError={() => setMessage('无法载入核对记录。仍可仅整理所选材料。')}
        onConfirm={rows => { setTarget(rows[0]); setSelecting(false) }} />}
    </div>}
    {link.panel}
    {refs.length > 0 && !valid && <p role="alert">请在上方选择适用的模型。混合图文时，两项须使用同一模型。</p>}
    {!ready && <div className={styles.actions}>
      <button type="button" className={styles.primary} disabled={link.blockPreview || !refs.length || !valid || loading || sending}
        onClick={() => void prepare()}>{loading ? '正在准备预览…' : '预览发送内容'}</button>
      {loading && <button type="button" onClick={discard}>取消预览</button>}
    </div>}
    {ready && choice && <section className={styles.preview} aria-label="发送预览">
      <h3>发送前核对</h3>
      <p>接收方为 <strong>{choice.service} · {choice.name}</strong>。以下为将发送的全部材料与上下文。</p>
      {ready.display.renderedInputs.items.map((item, i) => <figure key={ready.display.previewId + ':' + i}>
        <figcaption>材料 {i + 1}</figcaption>
        {item.kind === 'text' ? <pre>{item.text}</pre> :
          <img onLoad={event => {
            if (!event.currentTarget.naturalWidth || !event.currentTarget.naturalHeight) setImageError(true)
            else setImages(prior => new Set(prior).add(i))
          }} onError={() => setImageError(true)} src={'data:image/png;base64,' + item.pngBase64} alt={'第 ' + (i + 1) + ' 项实际发送的像素'} />}
      </figure>)}
      {context && <figure><figcaption>本次上下文</figcaption><pre>{context}</pre></figure>}
      {target && <p>目标记录第 {target.version} 版仅供本系统核对，未添加到发送内容。</p>}
      {!attempt && !visible && (imageError ? <p role="alert">预览图片未能显示。请取消预览后重试。</p> :
        <p role="status">正在显示所选图片…</p>)}
      {retryOf && <p>将根据上次未完成的任务，用当前预览重试一次。</p>}
      {!attempt && <p>发送后取消任务无法收回已发送的内容。未确认前可以更改范围。</p>}
      <div className={styles.actions}>
        {!attempt && <button type="button" disabled={sending} onClick={discard}>取消预览</button>}
        <button type="button" className={styles.primary} disabled={!active || sending || (!attempt && !visible)} onClick={() => void confirm()}>
          {sending ? '正在确认任务…' : attempt ? '重试原确认' : '确认发送给模型'}
        </button>
      </div>
    </section>}
    {message && <p role="alert">{message}</p>}
  </>
}
