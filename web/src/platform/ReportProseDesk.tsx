import { useLayoutEffect, useRef, useState } from 'react'
import { Check, Equal } from '@sinclair/typebox/value'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import { isModelList, modelPreview, type ModelOption, type ModelPreview } from '../../../contracts/model-preview.ts'
import type { SavedReport } from '../../../contracts/report-history.ts'
import {
  applyReportProsePlan, isReportProseRequest, prepareReportProse, type ReportProseRequest,
  type ReportProseSelection,
} from '../../../contracts/report-prose.ts'
import { ReportProsePicker } from './ReportProsePicker.tsx'
import type { ReportProseClient } from './report-prose-client.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './ReportProseDesk.module.css'

type Props = {
  head: SavedReport, client: ReportProseClient, signal: AbortSignal
  readLatest: (signal: AbortSignal) => Promise<SavedReport>
  expired: (error: unknown) => boolean, onDraft: (body: string) => void
}
type Ticket = { scope: ReportProseRequest, preview: ModelPreview }
type Phase = 'models' | 'preview' | 'confirm' | 'status' | 'cancel' | 'review' | 'draft'
const activity = {
  models: '正在读取可用模型…', preview: '正在核对原句…', confirm: '正在确认发送…', status: '正在查看任务…',
  cancel: '正在取消任务…', review: '正在核对整理结果…', draft: '正在核对最新版本…',
}
const failures = {
  scope_changed: '材料或授权已变化，请读取最新版后重新选择。', invalid_response: '未得到可核对的原句排列。',
  quota: '模型额度不足。', timeout: '整理超时。', unavailable: '整理服务暂不可用。',
}

function matches(head: SavedReport, { scope, preview }: Ticket) {
  if (!isReportProseRequest(scope) || !Check(modelPreview, preview) || preview.modelId !== scope.modelId ||
      !Number.isFinite(Date.parse(preview.expiresAt))) return false
  try {
    return Equal(preview.renderedInputs, prepareReportProse(head, scope.selection).render(head))
  } catch { return false }
}

// SavedReports mounts this panel only for one clean, online, current edition.
// Moving away abandons the local proposal, never a report write.
export function ReportProseDesk({ head, client, signal, readLatest, expired, onDraft }: Props) {
  const [open, setOpen] = useState(false)
  const [models, setModels] = useState<ModelOption[]>()
  const [modelId, setModelId] = useState('')
  const [selection, setSelection] = useState<ReportProseSelection>()
  const [ticket, setTicket] = useState<Ticket>()
  const [uncertain, setUncertain] = useState(false)
  const [job, setJob] = useState<ModelJob>()
  const [result, setResult] = useState<ReturnType<typeof applyReportProsePlan>>()
  const [phase, setPhase] = useState<Phase>()
  const [error, setError] = useState('')
  const pending = useRef<AbortController | null>(null)
  const model = models?.find(item => item.modelId === modelId)
  const waiting = job?.status === 'queued' || job?.status === 'running'
  const sending = phase === 'confirm' || uncertain
  const busy = !!phase

  useLayoutEffect(() => () => { pending.current?.abort() }, [client, signal, head])
  useLayoutEffect(() => {
    if (!ticket || job || sending) return
    const timer = window.setTimeout(() => {
      setTicket(undefined)
      setError('预览已过期，请重新预览。')
    }, Math.max(0, Date.parse(ticket.preview.expiresAt) - Date.now()))
    return () => window.clearTimeout(timer)
  }, [ticket, job, sending])

  function reset(next?: ReportProseSelection) {
    pending.current?.abort()
    pending.current = null
    setSelection(next)
    setPhase(undefined)
    setTicket(undefined)
    setJob(undefined)
    setResult(undefined)
    setUncertain(false)
    setError('')
  }

  function toggle() {
    reset()
    setModels(undefined)
    setModelId('')
    setOpen(!open)
    if (!open) void run('models')
  }

  async function run(action: Phase) {
    if (signal.aborted || pending.current) return
    const task = new AbortController()
    pending.current = task
    const life = AbortSignal.any([signal, task.signal])
    setPhase(action)
    setError('')
    let stage = action
    try {
      if (action === 'models') {
        const list = await client.models(life)
        if (life.aborted) return
        if (!isModelList(list)) throw new Error()
        setModels(list.items.filter(item => item.text))
        return
      }
      if (!selection || !model) return
      if (action === 'preview') {
        const scope = { modelId, selection }
        const preview = await client.preview(structuredClone(scope), life)
        if (life.aborted) return
        if (!matches(head, { scope, preview }) || Date.parse(preview.expiresAt) <= Date.now()) {
          setError('预览与所选原句不符或已过期。请重新选择。')
          return
        }
        setTicket({ scope, preview })
        return
      }
      if (!ticket || ticket.scope.modelId !== modelId || ticket.scope.selection !== selection) return
      const { preview, scope } = ticket
      if (action === 'draft') {
        if (!result?.suggestion || result.suggestion.baseVersion !== head.version) return
        const latest = await readLatest(life)
        if (life.aborted) return
        if (!Equal(head, latest)) {
          setResult(undefined)
          setTicket(undefined)
          setError('简报已更新，未改动草稿。请读取最新版后重新选择。')
        } else onDraft(result.suggestion.body)
        return
      }
      if (action === 'confirm' && (!matches(head, ticket) ||
          (!uncertain && Date.parse(preview.expiresAt) <= Date.now()))) {
        setUncertain(false)
        setTicket(undefined)
        setError('原预览已失效，请重新预览。')
        return
      }
      const next = action === 'confirm' ? await client.confirm(preview, life)
        : action === 'status' && job ? await client.status(job.jobId, life)
          : action === 'cancel' && job ? await client.cancel(job.jobId, life) : job
      if (life.aborted) return
      if (!Check(modelJob, next) || next.modelId !== modelId || (job && next.jobId !== job.jobId)) throw new Error()
      setJob(next)
      setUncertain(false)
      if (next.status !== 'succeeded') return
      stage = 'review'
      setPhase(stage)
      const plan = await client.review(next.jobId, structuredClone(scope), life)
      if (life.aborted) return
      setResult(applyReportProsePlan(head, scope.selection, plan))
    } catch (cause) {
      if (life.aborted || expired(cause)) return
      const rejected = cause instanceof SessionRequestError &&
        (cause.written === false || [400, 403, 404, 409, 429].includes(cause.status))
      if (stage === 'confirm' && !rejected) {
        setUncertain(true)
        setError('发送结果未确认。请用原预览核对同一任务。')
      } else if (stage === 'confirm' || stage === 'preview') {
        setUncertain(false)
        setTicket(undefined)
        setError('原句、版本或模型授权无法核对。请检查 AI 设置、读取最新版后重新预览。')
      } else if (stage === 'models') setError('暂时无法读取模型，请检查 AI 设置。仍可手动编辑。')
      else if (stage === 'review') setError('未能核对整理结果。可重新读取建议，或手动编辑正文。')
      else if (stage === 'draft') setError('暂时无法核对最新版本，未改动草稿。')
      else setError('尚未确认任务状态，请再次查看。')
    } finally {
      if (task === pending.current) { pending.current = null; setPhase(undefined) }
    }
  }

  return <section className={styles.desk} aria-label="简报正文整理">
    <button type="button" aria-expanded={open} onClick={toggle}>{open ? '关闭正文整理' : 'AI 整理正文'}</button>
    {open && <>
      {models && !models.length && <p>没有可用的正文整理模型。仍可手动编辑正文。</p>}
      {!!models?.length && <div hidden={!!job || sending}>
        <p>只调整所选原句的顺序和分段。请勿选择未经授权的内容。</p>
        <label>正文整理模型
          <select value={modelId} onChange={event => { reset(); setModelId(event.target.value) }}>
            <option value="">请选择接收方</option>
            {models.map(item => <option key={item.modelId} value={item.modelId}>{item.service} · {item.name}</option>)}
          </select>
        </label>
        {model && <ReportProsePicker key={modelId} head={head} draft={head.body} available onSelection={reset} />}
        {model && selection && !ticket &&
          <button type="button" disabled={busy} onClick={() => void run('preview')}>预览整理内容</button>}
      </div>}
      {ticket && model && !job && <section className={styles.box} aria-label="正文发送预览">
        <h3>第 {head.version} 版 · 发送预览</h3>
        <p>接收方　<strong>{model.service} · {model.name}</strong></p>
        <ol>{ticket.preview.renderedInputs.items.map((item, i) => <li key={i} translate="no" dir="auto">
          {item.kind === 'text' && item.text}
        </li>)}</ol>
        <p>以上是全部发送内容。发送后无法收回原文。</p>
        <div className={styles.actions}>
          {!sending && <button type="button" onClick={() => setTicket(undefined)}>取消预览</button>}
          <button type="button" disabled={busy} onClick={() => void run('confirm')}>
            {uncertain ? '重试原确认' : '确认发送给模型'}</button>
        </div>
      </section>}
      {job && <>
        <p role="status">{job.status === 'failed' ? failures[job.failure] :
          job.status === 'cancelled' ? '整理任务已取消。' : job.status === 'succeeded' ? '整理任务已完成。' :
            job.status === 'running' ? '正在整理正文。' : '整理任务正在排队。'}</p>
        {waiting && <div className={styles.actions}>
          <button type="button" disabled={busy} onClick={() => void run('status')}>查看整理状态</button>
          <button type="button" disabled={busy} onClick={() => void run('cancel')}>取消整理任务</button>
        </div>}
        {job.status === 'succeeded' && !result && ticket && !busy &&
          <button type="button" onClick={() => void run('review')}>重新读取建议</button>}
        {result && <section className={styles.box} aria-label="正文整理建议">
          <h3>原文</h3><div className={styles.passage} dir="auto" translate="no">{result.original}</div>
          {result.suggestion ? <>
            <h3>建议排列</h3><div className={styles.passage} dir="auto" translate="no">{result.proposed}</div>
            <p>请核对引文归属和上下文。填入草稿后仍需手动保存。</p>
            <button type="button" disabled={busy} onClick={() => void run('draft')}>填入正文草稿</button>
          </> : <p>建议与原文一致，正文未改动。</p>}
        </section>}
        {!waiting && !busy && <button type="button" onClick={() => { reset(); setModelId('') }}>重新选择</button>}
      </>}
      {(sending || waiting) && <p>关闭面板或编辑正文将停止本次核对，已发送的内容无法收回。</p>}
      {phase && <p role="status">{activity[phase]}</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </section>
}
