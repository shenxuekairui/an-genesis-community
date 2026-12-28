import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { ModelTarget } from '../../../contracts/model-preview.ts'
import { isModelSuggestions, type ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import { isRelationAdoption, relationshipEdit, type RelationDecision } from '../../../contracts/review-relation.ts'
import { isWorkflowDetail, type WorkflowDetail, type WorkflowList } from '../../../contracts/workflows.ts'
import type { ReviewFieldControl } from '../views/review/ReviewView.tsx'
import type { Receipt } from './ModelReceipts.tsx'
import type { ModelPort } from './model-requests.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './model-desk.module.css'

type Models = Pick<ModelPort, 'listWorkflows' | 'readWorkflow' | 'prepareRelation'>
type Props = {
  models: Models, item: Receipt, result: ModelSuggestions, candidate: string,
  control: ReviewFieldControl, active: boolean, signal: AbortSignal
  undo?: (before: WorkflowDetail, saved: WorkflowDetail) => ReactNode
}
type Step = WorkflowDetail['steps'][number]
type Plan = { before: WorkflowDetail, decision: RelationDecision, expected: WorkflowDetail }
type Attempt = { plan: Plan, command: ReturnType<Required<Models>['prepareRelation']> }
type History = Attempt & { busy: boolean, saved?: WorkflowDetail, rejection?: string }
const states = { planned: '计划中', running: '进行中', done: '已完成', skipped: '已跳过', aborted: '已中止' }
const stepLabel = (step: Step) => '第 ' + step.order + ' 步 · ' + step.action + '（' + states[step.state] + '）'

function summarize(flow: WorkflowDetail, decision: RelationDecision): Plan | undefined {
  const edit = relationshipEdit(flow, decision)
  if (!edit) return
  const expected = { ...flow, ...edit.changes, version: flow.version + 1 }
  if (isWorkflowDetail(expected)) return structuredClone({ before: flow, decision, expected })
}

function Direction({ plan }: { plan: Plan }) {
  const { before, expected, decision } = plan
  const target = before.steps.find(s => s.id === decision.stepId)!
  const prior = before.steps.find(s => s.id === decision.prerequisiteId)!
  const index = target.order - 1
  const previous = before.graph?.[index]?.dependsOn.join('、') || '无'
  return <>
    <strong>{before.code} · {before.title} · 第 {before.version} 版 → 第 {expected.version} 版</strong>
    <p>先完成 {stepLabel(prior)}</p>
    <p>再进行 {stepLabel(target)}</p>
    <small>目标记录 {decision.target.recordId} · 第 {decision.target.version} 版</small>
    <p>目标步骤的前置步骤编号　{previous} → {expected.graph![index]!.dependsOn.join('、')}</p>
    <pre>写入后的步骤理由　{expected.steps[index]!.reason}</pre>
    <small>只新增这条前置关系并追加人工理由。保留原步骤状态、记录版本和其他关系。</small>
  </>
}

function SelectRelation({ models, item, candidate, signal, target, submit }: {
  models: Required<Models>, item: Receipt, candidate: string, signal: AbortSignal, target: ModelTarget,
  submit: (attempt: Attempt) => void
}) {
  const [list, setList] = useState<WorkflowList>()
  const [flow, setFlow] = useState<WorkflowDetail>()
  const [child, setChild] = useState('')
  const [parent, setParent] = useState('')
  const [reason, setReason] = useState('')
  const [plan, setPlan] = useState<Plan>()
  const [problem, setProblem] = useState('')
  const [loading, setLoading] = useState(false)
  const read = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => { read.current?.abort() }, [])

  async function load(id?: string) {
    if (read.current || signal.aborted) return
    setFlow(undefined); setChild(''); setParent(''); setReason(''); setProblem('')
    if (id === '') return
    const task = new AbortController()
    const life = AbortSignal.any([signal, task.signal])
    read.current = task
    setLoading(true)
    try {
      if (!id) {
        setList(undefined)
        const page = await models.listWorkflows(life)
        if (!life.aborted) setList(page)
      } else {
        const row = list?.items.find(s => s.workflowId === id)
        if (!row) return
        const detail = await models.readWorkflow(id, life)
        if (life.aborted) return
        if (!isWorkflowDetail(detail) || detail.workflowId !== id || detail.version !== row.version ||
            detail.title !== row.title || detail.code !== row.code) {
          setProblem('工作流版本已变化，请刷新工作流后重新核对。')
        } else if (detail.method?.kind === 'template') setProblem('方法模板不能直接写入，请选择实际工作流。')
        else setFlow(detail)
      }
    } catch {
      if (!life.aborted) setProblem('暂时无法读取工作流，请检查连接或刷新后重试。')
    } finally {
      if (!life.aborted) { read.current = null; setLoading(false) }
    }
  }

  function preview() {
    if (!flow || signal.aborted) return
    const decision: RelationDecision = {
      workflow: { workflowId: flow.workflowId, version: flow.version }, target,
      stepId: child, prerequisiteId: parent, suggestionId: candidate, reason, confirmDependency: true,
    }
    const next = isRelationAdoption({ scope: item.request, decision }) && summarize(flow, decision)
    if (!next) {
      setProblem('无法添加这条前置关系。请核对理由及步骤，避免重复、循环或改动保留的重做历史。')
      return
    }
    setPlan(next)
    setProblem('')
  }

  function confirm() {
    if (!flow || !plan || signal.aborted) return
    try {
      if (!Equal(plan.before, flow) || !Equal(plan.decision.target, target)) throw new Error('STALE_PREVIEW')
      const command = models.prepareRelation(item.job, item.request, flow, plan.decision)
      submit({ command, plan })
    } catch {
      setPlan(undefined)
      setProblem('本次核对已失效，请刷新工作流并重新选择。')
    }
  }

  if (plan) return <section className={styles.preview} aria-label="确认前置关系">
    <Direction plan={plan} />
    <div className={styles.actions}>
      <button type="button" onClick={() => setPlan(undefined)}>取消写入</button>
      <button type="button" className={styles.primary} onClick={confirm}>确认写入工作流</button>
    </div>
  </section>
  const targets = flow?.steps.filter(step => step.recordRefs.some(ref =>
    ref.recordId === target.recordId && ref.version === target.version))
  const valid = child && parent && child !== parent && reason.trim() && reason.length <= 4096 &&
    !/[\u0000\p{Cs}]/u.test(reason)
  return <>
    <small>目标记录 {target.recordId} · 第 {target.version} 版</small>
    <p>请按实际流程选择步骤。预览后再确认，不会再次请求模型。</p>
    <button type="button" disabled={loading} onClick={() => void load()}>{list ? '刷新工作流' : '选择工作流'}</button>
    {loading && <p role="status">正在读取工作流…</p>}
    {list && (list.items.length ? <label>工作流
      <select value={flow?.workflowId ?? ''} disabled={loading} onChange={e => void load(e.target.value)}>
        <option value="">请选择工作流</option>
        {list.items.map(row => <option key={row.workflowId} value={row.workflowId}>
          {row.code} · {row.title} · 第 {row.version} 版</option>)}
      </select>
    </label> : <p role="status">暂无工作流。请先在工作流中关联这版目标记录。</p>)}
    {flow && targets && (!targets.length ? <p role="status">没有步骤引用这版目标记录，请选择其他工作流。</p>
      : flow.steps.length < 2 ? <p role="status">至少需要两个步骤才能建立前置关系。</p> : <>
        <label>目标步骤
          <select value={child} onChange={e => { setChild(e.target.value); setParent(''); setReason(''); setProblem('') }}>
            <option value="">选择引用这版记录的步骤</option>
            {targets.map(step => <option key={step.id} value={step.id}>{stepLabel(step)}</option>)}
          </select>
        </label>
        <label>前置步骤
          <select value={parent} disabled={!child} onChange={e => {
            setParent(e.target.value); setReason(''); setProblem('')
          }}>
            <option value="">选择需先完成的步骤</option>
            {flow.steps.filter(s => s.id !== child).map(step =>
              <option key={step.id} value={step.id}>{stepLabel(step)}</option>)}
          </select>
        </label>
        <label>关系理由
          <textarea rows={2} maxLength={4096} disabled={!parent} value={reason}
            onChange={e => { setReason(e.target.value); setProblem('') }} />
        </label>
        <button type="button" disabled={!valid} onClick={preview}>预览前置关系</button>
      </>)}
    {problem && <p role="alert">{problem}</p>}
  </>
}

function refusal(error: unknown) {
  if (!(error instanceof SessionRequestError) || error.retryable || error.written === true) return
  if (error.code === 'REVIEW_LINK_REQUIRED') return '尚未写入。请在目标记录中关联原始依据，再重新选择和预览。'
  if (['STALE_PREVIEW', 'VERSION_CONFLICT', 'NOT_FOUND'].includes(error.code)) {
    return '尚未写入。工作流、目标记录或材料可能已变化，请重新核对版本。'
  }
  if (error.written === false) return '本次未写入，请检查操作权限、步骤和理由。'
}

// Scope the entire set of suggestion histories to this authenticated result.
// Changing the selected suggestion only retires the unconfirmed editor.
export function ReviewRelation(props: Props) {
  const { item: { job, request, preview }, result, signal, models } = props
  const [owner, setOwner] = useState({ job, request, preview, result, signal, models, key: 0 })
  if (owner.signal !== signal || owner.job !== job || owner.request !== request || owner.result !== result ||
      owner.preview !== preview || owner.models.listWorkflows !== models.listWorkflows ||
      owner.models.readWorkflow !== models.readWorkflow ||
      owner.models.prepareRelation !== models.prepareRelation) {
    setOwner({ job, request, preview, result, signal, models, key: owner.key + 1 })
    return null
  }
  return <Relations key={owner.key} {...props} />
}

function Relations({ control, candidate, models, signal, active, item, result, undo }: Props) {
  const [history, setHistory] = useState(new Map<string, History>())
  const [locked, setLocked] = useState(signal.aborted)
  const running = useRef(new Map<string, AbortController>())
  useLayoutEffect(() => {
    const lock = () => setLocked(true)
    signal.addEventListener('abort', lock, { once: true })
    return () => {
      signal.removeEventListener('abort', lock)
      for (const flight of running.current.values()) flight.abort()
      running.current.clear()
    }
  }, [signal])

  async function send(attempt: Attempt, retry = false) {
    if (signal.aborted || !active || running.current.has(candidate) ||
        attempt.plan.decision.suggestionId !== candidate || (!retry && control.readOnly)) return
    const flight = new AbortController()
    const life = AbortSignal.any([signal, flight.signal])
    running.current.set(candidate, flight)
    const update = (next: History) => setHistory(old => new Map(old).set(candidate, next))
    update({ ...attempt, busy: true })
    control.report('writing')
    try {
      const saved = await attempt.command.save(life)
      if (life.aborted) return
      if (!Equal(saved, attempt.plan.expected)) throw new Error('INVALID_RESPONSE')
      update({ ...attempt, busy: false, saved })
      control.report('related')
    } catch (error) {
      if (life.aborted) return
      // A later rejection says nothing about an earlier lost response.
      // Once confirmed, the same command retries only the fixed-version read.
      const rejection = !retry && !attempt.command.confirmed && refusal(error)
      if (rejection) {
        update({ ...attempt, busy: false, rejection })
        control.report(undefined)
      } else update({ ...attempt, busy: false })
    } finally {
      running.current.delete(candidate)
    }
  }

  if (!active || signal.aborted || locked) return null
  const target = item.request.targetVersions[0]
  const suggestion = result.suggestions.find(row => row.id === candidate)
  const { listWorkflows, readWorkflow, prepareRelation } = models
  if (!target || item.request.targetVersions.length !== 1 || item.job.status !== 'succeeded' ||
      item.job.modelId !== item.request.modelId || suggestion?.role !== 'relationship' ||
      suggestion.uncertain || !suggestion.value?.trim() || !isModelSuggestions(result, item.request) ||
      !listWorkflows || !readWorkflow || !prepareRelation) return null
  const entry = history.get(candidate)
  if (!entry && control.readOnly) return null
  return <section className={styles.suggestion} aria-label="核对步骤关系">
    <h4>核对步骤关系</h4>
    {!entry ? <SelectRelation key={candidate} models={{ listWorkflows, readWorkflow, prepareRelation }}
      item={item} signal={signal} candidate={candidate} target={target} submit={attempt => void send(attempt)} />
      : <section className={styles.preview} aria-label="步骤关系核对结果">
        <Direction plan={entry.plan} />
        {entry.busy ? <p role="status">正在保存并核对工作流…</p> :
          entry.saved ? <>
            <p role="status">已建立前置关系 · {entry.saved.code} 第 {entry.saved.version} 版</p>
            {undo?.(entry.plan.before, entry.saved)}
          </> :
          entry.rejection ? <>
            <p role="alert">{entry.rejection}</p>
            {!control.readOnly && <button type="button" onClick={() => setHistory(old => {
              const next = new Map(old); next.delete(candidate); return next
            })}>返回核对</button>}
          </> : <>
            <p role="alert">{entry.command.confirmed ? '已收到回执，尚未核实保存版本。' : '尚未确认写入结果，请用原提交核对。'}</p>
            <button type="button" onClick={() => void send(entry, true)}>
              {entry.command.confirmed ? '重新读取已保存版本' : '重试原提交'}
            </button>
          </>}
      </section>}
  </section>
}
