import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import type { ModelPort } from './model-requests.ts'
import type { RelationAttempt } from './relation-requests.ts'
import { SessionRequestError } from './request-error.ts'
import { ReviewRelation } from './ReviewRelation.tsx'
import styles from './model-desk.module.css'

type Props = Omit<ComponentProps<typeof ReviewRelation>, 'models' | 'undo'> & { models: ModelPort }
type Undo = {
  attempt: RelationAttempt
  code: string
  from: number
  busy: boolean
  blocked?: boolean
  restored?: WorkflowDetail
}

// This wrapper stays mounted per suggestion. Leaving the page discards an
// unconfirmed prompt but never replaces a submitted operation with a new one.
export function ReviewWorkflow(props: Props) {
  const { active, signal, control, item, candidate, models } = props
  const [prompt, setPrompt] = useState(false)
  const [undo, setUndo] = useState<Undo>()
  const [problem, setProblem] = useState('')
  const pending = useRef<AbortController | undefined>(undefined)
  useLayoutEffect(() => { setPrompt(false) }, [active])
  useLayoutEffect(() => {
    setUndo(undefined); setProblem(''); setPrompt(false)
    return () => { pending.current?.abort(); pending.current = undefined }
  }, [signal, models, item.job, item.request, props.result, candidate])

  async function submit(next: Undo) {
    if (pending.current || !active || signal.aborted || next.restored || next.blocked) return
    const flight = new AbortController()
    pending.current = flight
    const life = AbortSignal.any([flight.signal, signal])
    setUndo({ ...next, busy: true }); setPrompt(false); setProblem('')
    control.report('undoing')
    try {
      const restored = await next.attempt.save(life)
      if (life.aborted) return
      setUndo({ ...next, busy: false, restored })
      control.report('undone')
    } catch (error) {
      if (life.aborted) return
      const blocked = error instanceof SessionRequestError &&
        ['OPERATION_REUSED', 'STALE_PREVIEW', 'NOT_FOUND', 'VERSION_CONFLICT'].includes(error.code)
      setUndo({ ...next, busy: false, blocked })
      if (blocked) setProblem('无法核实撤销，工作流可能已有后续修改。请到工作流历史核对。')
      else setProblem(next.attempt.confirmed ? '已收到撤销回执，尚未读回该版。' : '撤销尚未确认，请核对原操作。')
    } finally { if (pending.current === flight) pending.current = undefined }
  }

  function confirm(before: WorkflowDetail, saved: WorkflowDetail) {
    if (!active || !prompt || signal.aborted || undo || !models.prepareRelationUndo) return
    try {
      const attempt = models.prepareRelationUndo(item.job, candidate, before, saved)
      void submit({ attempt, code: saved.code, from: saved.version, busy: false })
    } catch { setProblem('原版本无法核实，请到工作流历史核对。') }
  }
  if (signal.aborted) return null
  if (undo) return active ? <section className={styles.suggestion} aria-label="步骤关系撤销结果">
    {undo.restored ? <p role="status">已撤销前置关系 · {undo.code} 第 {undo.restored.version} 版</p> : <>
      <p role="status">{undo.code} 第 {undo.from} 版 · {undo.busy ? '正在核对撤销结果…' : '撤销待核对'}</p>
      {problem && <p role="alert">{problem}</p>}
      {!undo.blocked && !undo.busy && <button type="button" onClick={() => void submit(undo)}>
        {undo.attempt.confirmed ? '重新读取撤销版本' : '重试原撤销'}</button>}
    </>}
  </section> : null
  return <ReviewRelation {...props} undo={(before, saved) => models.prepareRelationUndo && <>
    {problem && <p role="alert">{problem}</p>}
    {prompt ? <>
      <p>仅在第 {saved.version} 版仍为最新版时，追加一版恢复第 {before.version} 版的依赖和理由。原记录和历次工作流均保留。</p>
      <div className={styles.actions}>
        <button type="button" onClick={() => setPrompt(false)}>取消撤销</button>
        <button type="button" onClick={() => confirm(before, saved)}>确认撤销前置关系</button>
      </div>
    </> : <button type="button" onClick={() => setPrompt(true)}>撤销前置关系</button>}
  </>} />
}
