import { useLayoutEffect, useRef, useState } from 'react'
import type { UndoImpact } from '../../../contracts/batch-undo.ts'
import type { BatchReceipt } from '../../../contracts/batches.ts'
import type { createSessionClient } from './session-client.ts'
import { useFieldRequest } from './field-request.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { SessionRequestError } from './request-error.ts'

const reasons = {
  recordChanged: '运行已有变化或已移入回收站',
  sampleChanged: '样品已有后续状态',
  referenced: '已有其他记录引用本组内容',
}
type Attempt = { impact: UndoImpact, key: string }
type Props = {
  undo: ReturnType<ReturnType<typeof createSessionClient>['bindBatchPreview']>['undo']
  onUndone: () => void
  onPending: (pending: boolean) => void
  inspect: ReturnType<ReturnType<typeof createSessionClient>['bindBatchPreview']>['inspect']
  receipt: BatchReceipt
  ordinal: number
  operation: string
  offline: boolean
}

export function BatchImpact({ inspect, undo, receipt, ordinal, operation, offline, onPending, onUndone }: Props) {
  const [attempt, setAttempt] = useState<Attempt>()
  const [confirm, setConfirm] = useState(false)
  const { active: writing, sending: busy, setSending: setBusy } = useFieldRequest()
  const pending = useRef<AbortController | null>(null)
  const [problem, setProblem] = useState('')
  const [result, setResult] = useState<UndoImpact>()
  useLayoutEffect(() => {
    setConfirm(false)
    if (writing.current || attempt) return
    setProblem('')
    setBusy(false)
    setResult(undefined)
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [offline, operation, inspect])

  async function review() {
    if (pending.current || offline) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setProblem('')
    setResult(undefined)
    try {
      const value = await inspect(receipt, operation, ordinal, controller.signal)
      if (!controller.signal.aborted) setResult(value)
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error instanceof SessionRequestError && error.status === 409
        ? '这组回执已失效或已有更新的提交。未撤销任何内容。' : '暂时无法核对，请联网后再试。未撤销任何内容。')
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  async function commit(next: Attempt) {
    if (offline || writing.current || pending.current) return
    const controller = new AbortController()
    const { signal } = controller
    writing.current = controller
    setConfirm(false)
    setProblem('')
    setBusy(true)
    setAttempt(next)
    onPending(true)
    try {
      await undo(next.impact, next.key, signal)
      if (!signal.aborted) onUndone()
    } catch (cause) {
      if (signal.aborted) return
      const refused = cause instanceof SessionRequestError && cause.written === false
      if (refused && (!attempt || cause.code === 'STALE_PREVIEW')) {
        setAttempt(undefined)
        onPending(false)
        setResult(undefined)
        setProblem('撤销未写入。请重新查看影响，核对本组状态。')
      } else {
        setProblem('撤销结果尚未确认。请留在本页，联网后重试原撤销。')
      }
    } finally {
      if (writing.current === controller) {
        writing.current = null
        if (!signal.aborted) setBusy(false)
      }
    }
  }

  return <section aria-label="撤销影响">
    {!attempt && <button type="button" disabled={offline || busy} onClick={() => void review()}>
      {busy ? '正在核对…' : '查看撤销影响'}
    </button>}
    {attempt && <button type="button" disabled={offline || busy} onClick={() => void commit(attempt)}>
      {busy ? '正在撤销…' : '重试原撤销'}
    </button>}
    {offline && !attempt && <p>联网后可核对本组的撤销范围。</p>}
    {problem && <p role="alert">{problem}</p>}
    {result && <div role="status">
      <strong>第 {ordinal} 组 · 仅预览，未撤销</strong>
      <p>本组涉及运行 {result.counts.runs}、样品 {result.counts.samples}、读数 {result.counts.readings}。
        {ordinal > 1 && (result.rowKind === 'reading' ? '保留共用运行和前组读数。' : '前组内容保留。')}</p>
      {!!result.blockers.length && <p>无法整组撤销。{result.blockers.map(code => reasons[code]).join('。')}。</p>}
      {!attempt && !result.blockers.length && <button type="button" disabled={offline || busy}
        onClick={() => setConfirm(true)}>撤销本组</button>}
    </div>}
    {result && <Dialog open={confirm && !offline} title={'撤销第 ' + ordinal + ' 组？'} onClose={() => setConfirm(false)}
      footer={<>
        <button type="button" onClick={() => setConfirm(false)}>保留本组</button>
        <button type="button" disabled={offline || busy || !!attempt}
          onClick={() => void commit({ impact: result, key: crypto.randomUUID() })}>确认整组撤销</button>
      </>}>
      <p>将从当前台账移除这 {result.rows.length} 行。运行 {result.counts.runs}、样品 {result.counts.samples}、读数 {result.counts.readings}。</p>
      {ordinal > 1 && receipt.rowKind === 'reading' && <p>共用运行与之前的读数保留。</p>}
      <p>原始历史保留。撤销后不能恢复本组，也不能再向本批补交。</p>
    </Dialog>}
  </section>
}
