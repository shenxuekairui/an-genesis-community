import { useLayoutEffect, useRef, useState } from 'react'
import { Dialog } from '../../ui/Dialog.tsx'
import {
  attachments, slotKey, validPreview,
  type TransferPreview, type TransferRequest, type TransferViewProps,
} from './selection.ts'
import styles from './transfer.module.css'

type Props = TransferViewProps & { request: TransferRequest }

// A change of account, frozen revision or selection remounts this component.
// Check request identity even if the host cannot stop an outstanding read.
export function Review({ input, request, onPreview, onConfirm, onCancel, disabled }: Props) {
  const active = useRef<AbortController | null>(null)
  const [pending, setPending] = useState<'preview' | 'confirm' | null>(null)
  const [view, setView] = useState<TransferPreview | null>(null)
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [allowMissing, setAllowMissing] = useState(false)
  const [checkedFiles, setCheckedFiles] = useState(false)
  useLayoutEffect(() => () => {
    const current = active.current
    active.current = null
    current?.abort()
  }, [])

  function cancel() {
    if (pending === 'confirm') return
    const current = active.current
    active.current = null
    current?.abort()
    setPending(null)
    setView(null)
    setError('')
    onCancel?.()
  }

  async function preview() {
    if (active.current || disabled) return
    const controller = new AbortController()
    active.current = controller
    setPending('preview')
    setError('')
    setView(null)
    setSubmitted(false)
    setCheckedFiles(false)
    setAllowMissing(false)
    try {
      const result = await onPreview(structuredClone(request), controller.signal)
      if (active.current !== controller) return
      if (!validPreview(result, request)) throw new Error('INVALID_PREVIEW')
      setView(structuredClone(result))
    } catch {
      if (active.current === controller) setError('无法核对预览，请检查版本与原件后重试。')
    } finally {
      if (active.current === controller) {
        active.current = null
        setPending(null)
      }
    }
  }

  const files = request.scope === 'handoff' ? request.files : []
  const selected = new Set(files.map(slotKey))
  const missing = new Set(view?.missingFiles?.map(slotKey))
  const readable = files.length - missing.size
  const ready = view && (!view.missing || allowMissing) && (!readable || checkedFiles)
  async function confirm() {
    if (disabled || active.current || !view || !ready) return
    const controller = new AbortController()
    active.current = controller
    setPending('confirm')
    setError('')
    try {
      await onConfirm({ previewId: view.previewId, allowMissing: view.missing > 0 && allowMissing }, controller.signal)
      if (active.current !== controller) return
      setView(null)
      setSubmitted(true)
    } catch {
      if (active.current === controller) setError('导出结果未确认，请核对原请求后重试。')
    } finally {
      if (active.current === controller) {
        active.current = null
        setPending(null)
      }
    }
  }

  const method = request.scope !== 'process' && request.methodVersion !== undefined
  return <>
    <div className={styles.actions}>
      <button type="button" disabled={disabled || !!pending || !!view}
        onClick={() => void preview()}>{pending === 'preview' ? '正在核对…' : '预览导出'}</button>
      {pending === 'preview' && <button type="button" onClick={cancel}>取消预览</button>}
      {submitted && <span role="status">已提交导出请求。</span>}
      {!view && error && <span role="alert">{error}</span>}
    </div>
    <Dialog open={!!view} title="核对导出范围" onClose={cancel} dismissible={!pending}
      footer={<div className={styles.actions}>
        <button type="button" disabled={!!pending} onClick={cancel}>取消</button>
        <button type="button" className={styles.primary} disabled={!!pending || !ready || disabled}
          onClick={() => void confirm()}>{pending === 'confirm' ? '正在提交…' : '确认导出'}</button>
      </div>}>
      {view && <div className={styles.review}>
        {request.scope === 'method' ? <strong>仅方法模板 · {input.method?.title} · 第 {request.methodVersion} 版</strong> : <>
          <strong>{request.scope === 'process' ? '本次经过' : '完整交接包'} · {request.workflow.code} · 第 {request.workflow.version} 版</strong>
          <small>数据截止 {request.workflow.asOf}</small>
          <p>{view.counts.records} 条记录 · {view.counts.distinctRuns} 次运行 · {view.counts.steps} 个步骤</p>
          {view.external > 0 && <p>外部位置 {view.external} 项，仅引用，不含原始数据。</p>}
          {view.redactions?.length ? <p>将脱敏 {view.redactions.join('、')}</p> : null}
          {view.privateWarnings.map((warning, index) => <p key={index} className={styles.warning}>{warning}</p>)}
        </>}
        <p>预计大小 {view.bytes.toLocaleString('zh-CN')} 字节</p>
        {request.scope === 'handoff' && <>
          <p>{method ? '含方法模板第 ' + request.methodVersion + ' 版' : '未选方法模板，包内仅说明未提供。'}</p>
          {request.excludeRefs.length > 0 && <p>已排除讨论 {request.excludeRefs.join('、')}</p>}
          <strong>{readable ? '拟附原件 ' + readable + ' 份' : '不附原件'}</strong>
          {attachments(input).filter(file => selected.has(slotKey(file.ref))).map(({ ref, name }) =>
            <p key={slotKey(ref)} className={missing.has(slotKey(ref)) ? styles.warning : undefined}>
              {missing.has(slotKey(ref)) ? '缺失' : '拟附'} · {ref.code} 第 {ref.version} 版 第 {ref.slot} 份 · <bdi>{name}</bdi>
            </p>)}
        </>}
        {readable > 0 && <label className={styles.choice}>
          <input type="checkbox" checked={checkedFiles} disabled={!!pending}
            onChange={event => setCheckedFiles(event.target.checked)} />
          <span>我已检查整份原件中的私人信息，同意附上所列原件</span>
        </label>}
        {view.missing > 0 && <>
          <p className={styles.warning}>缺失 {view.missing} 项。可重新核对，或保留缺件说明继续。</p>
          <div className={styles.actions}>
            <button type="button" disabled={!!pending} onClick={() => void preview()}>重试缺件</button>
          </div>
          <label className={styles.choice}>
            <input type="checkbox" checked={allowMissing} disabled={!!pending}
              onChange={event => setAllowMissing(event.target.checked)} />
            <span>我已核对缺失项，同意缺件导出</span>
          </label>
        </>}
        {error && <p role="alert">{error}</p>}
      </div>}
    </Dialog>
  </>
}
