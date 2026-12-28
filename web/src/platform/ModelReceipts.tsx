import { useEffect, useMemo, useRef, useState } from 'react'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'
import { desktopPhotoOptions } from './desktop-photo-options.ts'
import { DesktopPhotoDrafts } from './DesktopPhotoDrafts.tsx'
import type { ModelJob } from '../../../contracts/model-job.ts'
import { ReviewFieldsPanel } from './ReviewFieldsPanel.tsx'
import { ReviewWorkflow } from './ReviewWorkflow.tsx'
import { ReviewRejection } from './ReviewRejection.tsx'
import type { RejectionReceipt } from '../../../contracts/review-rejections.ts'
import { ReviewBatch } from './ReviewBatch.tsx'
import { ReviewView } from '../views/review/index.ts'
import type { PreviewRequest, ModelPreview } from '../../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { ModelPort } from './model-requests.ts'
import styles from './model-desk.module.css'

export type Receipt = { job: ModelJob, request: PreviewRequest, preview: ModelPreview, result?: ModelSuggestions }
type Props = {
  library?: CatalogWorkspacePort | undefined
  items: Receipt[], models: ModelPort, signal: AbortSignal, active: boolean
  reversals?: readonly RejectionReceipt[]
  update: (item: Receipt) => void
}

const failures = {
  timeout: '任务已超时', quota: '已达到请求或用量上限', unavailable: '模型暂时不可用',
  scope_changed: '来源或设置已更新', invalid_response: '未收到可核对的结果',
}
const roles = {
  observation: '观察', operation: '操作', result: '结果', interpretation: '解释', hypothesis: '假设',
  plan: '计划', timepoint: '时点', duration: '时长', relationship: '关系', unknown: '需核对',
}

function JobCard({ item, models, library, signal, active, update, reversals = [] }: Omit<Props, 'items'> & { item: Receipt }) {
  const { job, request, result } = item
  const [source, setSource] = useState<{ item: Receipt, data: ModelSuggestions | null }>()
  const drafts = useMemo(() => library && source?.item === item && source.data ?
    desktopPhotoOptions({ ...item, result: source.data }, library) : [], [item, library, source])
  useEffect(() => {
    if (!library || !models.photoDraft || !active || signal.aborted || !result || source?.item === item ||
        job.status !== 'succeeded' || request.context || request.targetVersions.length ||
        request.sourceRefs.length > 4 || request.sourceRefs.some(r => r.locator.kind !== 'page') ||
        item.preview.renderedInputs.items.some(i => i.kind !== 'image')) return
    const controller = new AbortController()
    const life = AbortSignal.any([signal, controller.signal])
    void models.photoDraft(job, request, life).then(data => {
      if (!life.aborted) setSource({ item, data: data.transcript === result.transcript ? data : null })
    }, () => { if (!life.aborted) setSource({ item, data: null }) })
    return () => controller.abort()
  }, [active, item, job, library, models, request, result, signal, source])
  const [reviewing, setReviewing] = useState<boolean>()
  const [revision, setRevision] = useState(0)
  const [unverified, setUnverified] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const pending = job.status === 'queued' || job.status === 'running'
  const cancelKey = useRef<string | undefined>(undefined)
  const read = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    if (!active || signal.aborted || unverified || cancelling || result || (!pending && job.status !== 'succeeded')) return
    const ctrl = new AbortController()
    read.current = ctrl
    const life = AbortSignal.any([signal, ctrl.signal])
    const timer = window.setTimeout(async () => {
      try {
        const next: Receipt = pending ? { ...item, job: await models.read(job, life) } :
          { ...item, result: await models.suggestions(job, request, life) }
        if (!life.aborted) update(next)
      } catch { if (!life.aborted) setUnverified(true) }
    }, pending ? 1200 : 0)
    return () => { window.clearTimeout(timer); ctrl.abort() }
  }, [active, job, models, pending, result, revision, signal, unverified, cancelling, request, update])

  async function cancel() {
    if (!active || signal.aborted || !pending || cancelling) return
    read.current?.abort()
    setCancelling(true)
    cancelKey.current ??= crypto.randomUUID()
    try {
      const next = await models.cancel(job, cancelKey.current, signal)
      if (!signal.aborted) { update({ ...item, job: next }); setUnverified(false) }
    } catch { if (!signal.aborted) setUnverified(true) }
    finally { if (!signal.aborted) setCancelling(false) }
  }
  return <article className={styles.ticket}>
    <h4>{pending ? '正在整理' : job.status === 'succeeded' ? '整理完成' :
      job.status === 'cancelled' ? '任务已取消' : job.failure && failures[job.failure]}</h4>
    <p>{job.modelId} · {request.sourceRefs.length} 项材料 · {(job.elapsedMs / 1000).toFixed(1)} 秒</p>
    <small>任务编号 {job.jobId}</small>
    {job.status === 'succeeded' && !result && !unverified &&
      <p role="status">{active ? '正在读取建议…' : '建议待读取。'}</p>}
    {pending && <button type="button" disabled={!active || cancelling} onClick={() => void cancel()}>
      {cancelling ? '正在确认取消…' : '取消任务'}</button>}
    {unverified && <p role="alert">{job.status === 'succeeded' ? '建议未能取回，已保留完成记录。' : '暂时无法核实任务状态。'}
      <button type="button" disabled={!active} onClick={() => { setRevision(n => n + 1); setUnverified(false) }}>
        {job.status === 'succeeded' ? '重新读取建议' : '核对任务状态'}</button></p>}
    {job.status === 'failed' && <p>原记录未变动。可以手动整理，也可以重新预览后重试。</p>}
    {source?.item === item && !source.data && <p role="alert">暂时无法核对图片来源。
      <button type="button" disabled={!active} onClick={() => setSource(undefined)}>重新核对图片</button></p>}
    {drafts.length > 0 && <div hidden={!!reviewing}>
      <DesktopPhotoDrafts options={drafts} preview={item.preview} signal={signal} active={active && !reviewing} />
    </div>}
    {result && <button type="button" aria-expanded={!!reviewing} disabled={!active}
      onClick={() => setReviewing(!reviewing)}>{reviewing ? '返回建议摘要' : '对照原文逐项复核'}</button>}
    {result && reviewing !== undefined && <div hidden={!reviewing}>
      <ReviewView job={job} request={request} preview={item.preview} result={result}
        rejectionCheck={(candidate, control, selected) => <ReviewRejection candidate={candidate} models={models}
          item={item} result={result} signal={signal} active={active && reviewing && selected}
          readOnly={control.readOnly} report={control.report} reversals={reversals} />}
        batchCheck={control => <ReviewBatch item={item} result={result} models={models}
          active={active && reviewing} signal={signal} control={control} />}
        relationCheck={(candidate, control, selected) => <ReviewWorkflow candidate={candidate} control={control}
          item={item} result={result} models={models} signal={signal} active={active && reviewing && selected} />}
        fieldCheck={(candidate, control) => <ReviewFieldsPanel candidate={candidate} item={item} control={control}
          result={result} models={models} signal={signal} active={active && reviewing &&
            result.suggestions.find(row => row.id === candidate)?.role !== 'relationship'} />} />
    </div>}
    {result && !reviewing && <>
      <h4>转写</h4><pre>{result.transcript || '没有可读文字'}</pre>
      <h4>建议摘要</h4>
      {result.suggestions.length === 0 && <p>没有可核对的建议。</p>}
      {result.suggestions.map(s => <div key={s.id} className={styles.suggestion}>
        <span>{roles[s.role]}{s.uncertain && s.role !== 'unknown' ? ' · 需核对' : ''}</span>
        {!s.uncertain && s.value && <strong>{s.value}</strong>}
        <p>{s.reason}</p>
        <small>{s.sourceRefs.map(ref => {
          const loc = ref.locator
          return loc.kind === 'text' ? '原文第 ' + (loc.start + 1) + ' 至 ' + loc.end + ' 字' :
            '第 ' + loc.page + ' 页' + (loc.kind === 'page' ? '整页' : '局部')
        }).join('、')}</small>
      </div>)}
    </>}
  </article>
}

export function ModelReceipts({ items, ...props }: Props) {
  return items.length > 0 ? <section className={styles.panel} aria-label="本次登录的整理任务">
    <h3>本次登录的整理任务</h3>
    {items.map(item => <JobCard key={item.job.jobId} item={item} {...props} />)}
  </section> : null
}
